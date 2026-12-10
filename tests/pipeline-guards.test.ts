import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

/**
 * 管线运行记录的清理与退避：
 * - 崩溃遗留的 running 行超过 6h 要收尾为 failed，健康统计不能永远显示“运行中”；
 * - 失败后的 30 分钟退避必须只看最近一次运行；
 * - 收盘后的新鲜度按“当日收盘时刻”算，上午的成功不能挡住收盘后的修正。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-guards-'))
let dbModule: typeof import('../lib/db')
let pipeline: typeof import('../lib/pipeline')

async function insertRun({
  job = 'fetch-market',
  status,
  startedAt,
  finishedAt = null,
  error = null,
}: {
  job?: string
  status: 'running' | 'success' | 'failed'
  startedAt: string
  finishedAt?: string | null
  error?: string | null
}) {
  const db = await dbModule.getDb()
  await db.execute({
    sql: `INSERT INTO pipeline_run (job_name, batch_id, retry_count, status, started_at, finished_at, error)
          VALUES (?, 'test', 0, ?, ?, ?, ?)`,
    args: [job, status, startedAt, finishedAt, error],
  })
}

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = path.join(dir, 'guards.db')
  vi.resetModules()
  dbModule = await import('../lib/db')
  pipeline = await import('../lib/pipeline')
  await dbModule.getDb()
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  const db = await dbModule.getDb()
  await db.execute({ sql: 'DELETE FROM pipeline_run' })
})

describe('isJobFreshSince', () => {
  it('只认指定时刻之后的成功', async () => {
    const now = Date.now()
    await insertRun({
      status: 'success',
      startedAt: new Date(now - 5 * 3600_000).toISOString(),
      finishedAt: new Date(now - 1 * 3600_000).toISOString(),
    })
    await expect(pipeline.isJobFreshSince('fetch-market', now - 2 * 3600_000)).resolves.toBe(true)
    await expect(pipeline.isJobFreshSince('fetch-market', now - 30 * 60_000)).resolves.toBe(false)
  })

  it('没有成功记录时为 false', async () => {
    await insertRun({ status: 'failed', startedAt: new Date().toISOString(), error: 'boom' })
    await expect(pipeline.isJobFreshSince('fetch-market', 0)).resolves.toBe(false)
  })
})

describe('isJobBackingOff', () => {
  it('最近一次失败在窗口内才退避', async () => {
    const now = Date.now()
    await insertRun({
      status: 'failed',
      startedAt: new Date(now - 10 * 60_000).toISOString(),
      finishedAt: new Date(now - 10 * 60_000).toISOString(),
      error: 'upstream',
    })
    await expect(pipeline.isJobBackingOff('fetch-market', 30 * 60_000)).resolves.toBe(true)
    await expect(pipeline.isJobBackingOff('fetch-market', 5 * 60_000)).resolves.toBe(false)
  })

  it('更早的失败不挡最近一次成功', async () => {
    const now = Date.now()
    await insertRun({
      status: 'failed',
      startedAt: new Date(now - 60 * 60_000).toISOString(),
      finishedAt: new Date(now - 60 * 60_000).toISOString(),
      error: 'upstream',
    })
    await insertRun({
      status: 'success',
      startedAt: new Date(now - 2 * 60_000).toISOString(),
      finishedAt: new Date(now - 2 * 60_000).toISOString(),
    })
    await expect(pipeline.isJobBackingOff('fetch-market', 30 * 60_000)).resolves.toBe(false)
  })

  it('running 也算退避，避免同一 job 并发抓取', async () => {
    await insertRun({ status: 'running', startedAt: new Date().toISOString() })
    await expect(pipeline.isJobBackingOff('fetch-market', 30 * 60_000)).resolves.toBe(true)
  })
})

describe('reapStalePipelineRuns', () => {
  it('只把超过时限的 running 收尾，混存的时间格式都按 UTC 判断', async () => {
    const now = new Date('2026-12-10T08:00:00.000Z')
    // 旧代码用 datetime('now') 写的是空格格式
    await insertRun({ status: 'running', startedAt: '2026-12-10 01:00:00' })
    await insertRun({ status: 'running', startedAt: '2026-12-10T07:30:00.000Z' })

    await expect(pipeline.reapStalePipelineRuns(6 * 3600_000, now)).resolves.toBe(1)

    const db = await dbModule.getDb()
    const rows = await db.execute({
      sql: 'SELECT started_at, status, error FROM pipeline_run ORDER BY started_at',
    })
    expect(rows.rows[0]).toMatchObject({
      status: 'failed',
      error: 'stale: run never completed',
    })
    expect(rows.rows[1]).toMatchObject({ status: 'running' })
  })

  it('startPipelineRun 启动时顺带清理遗留行', async () => {
    const old = new Date(Date.now() - 7 * 3600_000).toISOString()
    await insertRun({ status: 'running', startedAt: old })

    const runId = await pipeline.startPipelineRun('fetch', 'batch-1')
    expect(runId).toBeGreaterThan(0)

    const db = await dbModule.getDb()
    const rows = await db.execute({
      sql: 'SELECT status FROM pipeline_run ORDER BY started_at',
    })
    expect(rows.rows.map((row) => row.status)).toEqual(['failed', 'running'])
  })
})
