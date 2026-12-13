import path from 'path'
import os from 'os'
import fs from 'fs'
import type { NextApiRequest, NextApiResponse } from 'next'
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

/**
 * 研究任务接口：plan 只读不落库、start 才入库并入队、retry 只允许失败任务，
 * 以及跨站写入与错误码约定。
 */

const tasksMock = vi.hoisted(() => ({
  enqueueTask: vi.fn(async () => ({ id: 'task-1', status: 'queued', type: 'desk_investigation' })),
  scheduleTaskDrain: vi.fn(),
}))

vi.mock('../lib/cockpit/tasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/cockpit/tasks')>()
  return { ...actual, ...tasksMock }
})

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-research-play-api-test-'))

let handler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>
let dbModule: typeof import('../lib/db')

function mockReq(method: string, options: {
  query?: Record<string, string>
  body?: unknown
  headers?: Record<string, string>
} = {}): NextApiRequest {
  return {
    method,
    query: options.query || {},
    body: options.body,
    headers: options.headers || {},
    cookies: {},
  } as unknown as NextApiRequest
}

function mockRes() {
  const res: any = {
    _status: 200,
    _body: null,
    _headers: {} as Record<string, unknown>,
    status(code: number) { this._status = code; return this },
    setHeader(name: string, value: unknown) { this._headers[name] = value; return this },
    json(body: unknown) { this._body = body; return this },
  }
  return res as NextApiResponse & typeof res
}

async function playCount(): Promise<number> {
  const db = await dbModule.getDb()
  const rows = await db.execute('SELECT COUNT(*) AS n FROM desk_investigations')
  return Number(rows.rows[0].n)
}

describe('/api/cockpit/research-plays', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    delete process.env.COCKPIT_DEMO
    process.env.NEWS_DB_PATH = path.join(dir, 'research-play-api.db')
    vi.resetModules()
    handler = (await import('../pages/api/cockpit/research-plays')).default
    dbModule = await import('../lib/db')
    const db = await dbModule.getDb()
    await db.execute({
      sql: `INSERT OR IGNORE INTO symbols (code, name, exchange, industry_l1, source_id, updated_at)
            VALUES ('600519.SH', '示例白酒', 'SSE', '食品饮料', 'test', ?)`,
      args: [new Date().toISOString()],
    })
    await db.execute({
      sql: `INSERT OR REPLACE INTO industry_daily (trade_date, industry, source_id, computed_at)
            VALUES (date('now'), '测试行业', 'test', ?)`,
      args: [new Date().toISOString()],
    })
  })

  beforeEach(async () => {
    tasksMock.enqueueTask.mockClear()
    tasksMock.scheduleTaskDrain.mockClear()
    const db = await dbModule.getDb()
    await db.execute('DELETE FROM desk_investigation_steps')
    await db.execute('DELETE FROM desk_investigations')
  })

  it('GET 返回空列表并禁止缓存', async () => {
    const res = mockRes()
    await handler(mockReq('GET'), res)
    expect(res._status).toBe(200)
    expect(res._body.data.plays).toEqual([])
    expect(res._headers['Cache-Control']).toContain('no-store')
  })

  it('plan 只生成计划，不写库也不入队', async () => {
    const res = mockRes()
    await handler(mockReq('POST', {
      body: { action: 'plan', template: 'symbol_track', code: '600519.SH', focus: '渠道库存' },
    }), res)
    expect(res._status).toBe(200)
    expect(res._body.data.plan.title).toContain('示例白酒')
    expect(res._body.data.plan.questions).toHaveLength(6)
    expect(res._body.data.plan.focus).toBe('渠道库存')
    expect(await playCount()).toBe(0)
    expect(tasksMock.enqueueTask).not.toHaveBeenCalled()
  })

  it('start 入库并经确认后入队，重复提交复用同一条', async () => {
    const first = mockRes()
    await handler(mockReq('POST', {
      body: { action: 'start', template: 'symbol_track', code: '600519.SH' },
    }), first)
    expect(first._status).toBe(200)
    expect(first._body.data.created).toBe(true)
    expect(first._body.data.plan.title).toContain('示例白酒')
    const investigationId = first._body.data.investigation.id
    expect(first._body.data.investigation.status).toBe('queued')
    expect(first._body.data.task.id).toBe('task-1')
    expect(tasksMock.enqueueTask).toHaveBeenCalledTimes(1)
    expect(tasksMock.enqueueTask).toHaveBeenCalledWith({
      type: 'desk_investigation',
      params: { investigationId },
    })
    expect(tasksMock.scheduleTaskDrain).toHaveBeenCalledTimes(1)
    expect(await playCount()).toBe(1)

    const second = mockRes()
    await handler(mockReq('POST', {
      body: { action: 'start', template: 'symbol_track', code: '600519.SH' },
    }), second)
    expect(second._status).toBe(200)
    expect(second._body.data.created).toBe(false)
    expect(second._body.data.investigation.id).toBe(investigationId)
    expect(second._body.data.task).toBeNull()
    expect(tasksMock.enqueueTask).toHaveBeenCalledTimes(1)
    expect(await playCount()).toBe(1)
  })

  it('GET 列表与详情都带计划，未知 ID 返回 404', async () => {
    const created = mockRes()
    await handler(mockReq('POST', {
      body: { action: 'start', template: 'industry_event', industry: '测试行业' },
    }), created)
    const id = created._body.data.investigation.id

    const listed = mockRes()
    await handler(mockReq('GET'), listed)
    expect(listed._status).toBe(200)
    expect(listed._body.data.plays).toHaveLength(1)
    expect(listed._body.data.plays[0].plan.industry).toBe('测试行业')

    const detail = mockRes()
    await handler(mockReq('GET', { query: { id } }), detail)
    expect(detail._status).toBe(200)
    expect(detail._body.data.investigation.id).toBe(id)
    expect(detail._body.data.investigation.approvedAt).toBeTruthy()

    const missing = mockRes()
    await handler(mockReq('GET', { query: { id: 'missing-play' } }), missing)
    expect(missing._status).toBe(404)
    expect(missing._body.error.code).toBe('PLAY_NOT_FOUND')
  })

  it('跨站写入被拒绝，非法输入与未知动作返回 400', async () => {
    const cross = mockRes()
    await handler(mockReq('POST', {
      headers: { origin: 'https://evil.example', host: 'localhost:3211' },
      body: { action: 'start', template: 'symbol_track', code: '600519.SH' },
    }), cross)
    expect(cross._status).toBe(403)
    expect(cross._body.error.code).toBe('ORIGIN_MISMATCH')
    expect(await playCount()).toBe(0)
    expect(tasksMock.enqueueTask).not.toHaveBeenCalled()

    const invalidTarget = mockRes()
    await handler(mockReq('POST', {
      body: { action: 'start', template: 'symbol_track', code: '688999.SH' },
    }), invalidTarget)
    expect(invalidTarget._status).toBe(400)
    expect(invalidTarget._body.error.code).toBe('PLAY_FAILED')
    expect(invalidTarget._body.error.message).toContain('未收录')
    expect(await playCount()).toBe(0)

    const invalidAction = mockRes()
    await handler(mockReq('POST', { body: { action: 'delete-all' } }), invalidAction)
    expect(invalidAction._status).toBe(400)
    expect(invalidAction._body.error.code).toBe('INVALID_ACTION')
  })

  it('retry 只接受失败的已有计划任务', async () => {
    const created = mockRes()
    await handler(mockReq('POST', {
      body: { action: 'start', template: 'symbol_track', code: '600519.SH', focus: '重试样本' },
    }), created)
    const id = created._body.data.investigation.id
    tasksMock.enqueueTask.mockClear()
    tasksMock.scheduleTaskDrain.mockClear()

    const queued = mockRes()
    await handler(mockReq('POST', { body: { action: 'retry', id } }), queued)
    expect(queued._status).toBe(409)
    expect(queued._body.error.code).toBe('PLAY_NOT_RETRYABLE')
    expect(tasksMock.enqueueTask).not.toHaveBeenCalled()

    const db = await dbModule.getDb()
    await db.execute({
      sql: "UPDATE desk_investigations SET status = 'failed', error_message = '模拟失败' WHERE id = ?",
      args: [id],
    })
    const retried = mockRes()
    await handler(mockReq('POST', { body: { action: 'retry', id } }), retried)
    expect(retried._status).toBe(200)
    expect(retried._body.data.created).toBe(true)
    expect(retried._body.data.investigation.status).toBe('queued')
    expect(retried._body.data.investigation.plan).toBeTruthy()
    expect(retried._body.data.task.id).toBe('task-1')
    expect(tasksMock.enqueueTask).toHaveBeenCalledWith({
      type: 'desk_investigation',
      params: { investigationId: id },
    })

    const missing = mockRes()
    await handler(mockReq('POST', { body: { action: 'retry', id: 'missing-play' } }), missing)
    expect(missing._status).toBe(404)
    expect(missing._body.error.code).toBe('PLAY_NOT_FOUND')

    const invalid = mockRes()
    await handler(mockReq('POST', { body: { action: 'retry', id: '' } }), invalid)
    expect(invalid._status).toBe(400)
    expect(invalid._body.error.code).toBe('INVALID_ID')
  })

  it('没有计划行的调查任务不能通过 retry 执行', async () => {
    const db = await dbModule.getDb()
    await db.execute({
      sql: `INSERT INTO desk_investigations
              (id, lane, status, trigger_reason, question, budget_json, dedupe_key, created_at)
            VALUES ('plain-failed', 'interactive', 'failed', '普通调查', '问题', '{}', 'plain-failed', ?)`,
      args: [new Date().toISOString()],
    })
    const res = mockRes()
    await handler(mockReq('POST', { body: { action: 'retry', id: 'plain-failed' } }), res)
    expect(res._status).toBe(404)
    expect(res._body.error.code).toBe('PLAY_NOT_FOUND')
  })
})
