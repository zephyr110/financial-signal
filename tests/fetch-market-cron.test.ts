import path from 'path'
import os from 'os'
import fs from 'fs'
import type { NextApiRequest, NextApiResponse } from 'next'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'

/**
 * fetch-market 的调度语义：
 * 盘中绝不能把盘中价写成当天日线；收盘后只认“收盘后的成功”，
 * 失败要退避 30 分钟，force 只能越过新鲜度/退避，不能越过收盘门槛。
 */

const marketMock = vi.hoisted(() => ({
  fetchMarketData: vi.fn(),
  saveMarketData: vi.fn(),
  runBacktest: vi.fn(),
  marketCloseAt: (tradeDate: string) => new Date(`${tradeDate}T15:05:00+08:00`).getTime(),
}))

vi.mock('../lib/market', () => marketMock)
vi.mock('../lib/cronAuth', () => ({ assertCronAuth: vi.fn(async () => true) }))
vi.mock('../lib/china-calendar', () => ({ isChinaMarketOpen: vi.fn(async () => true) }))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-market-cron-'))
let handler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>
let dbModule: typeof import('../lib/db')

function mockReq(query: Record<string, string> = {}): NextApiRequest {
  return { method: 'GET', query, headers: {} } as unknown as NextApiRequest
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

async function insertRun(status: 'success' | 'failed' | 'running', startedAt: string) {
  const db = await dbModule.getDb()
  await db.execute({
    sql: `INSERT INTO pipeline_run (job_name, batch_id, retry_count, status, started_at, finished_at, error)
          VALUES ('fetch-market', 'seed', 0, ?, ?, ?, ?)`,
    args: [
      status,
      startedAt,
      status === 'running' ? null : startedAt,
      status === 'failed' ? 'upstream unavailable' : null,
    ],
  })
}

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  delete process.env.DESKTOP_MODE
  delete process.env.CRON_SECRET
  process.env.NEWS_DB_PATH = path.join(dir, 'fetch-market.db')
  vi.resetModules()
  dbModule = await import('../lib/db')
  await dbModule.getDb()
  const route = await import('../pages/api/cron/fetch-market')
  handler = route.default
})

afterAll(() => {
  vi.useRealTimers()
  fs.rmSync(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const db = await dbModule.getDb()
  await db.execute({ sql: 'DELETE FROM pipeline_run' })
  marketMock.fetchMarketData.mockReset().mockResolvedValue([{ code: 'BK0479', close: 1 }])
  marketMock.saveMarketData.mockReset().mockResolvedValue(163)
  marketMock.runBacktest.mockReset().mockResolvedValue({ pairs: 5 })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('fetch-market cron', () => {
  it('15:05 前跳过，force 也不能把盘中价写成日线', async () => {
    vi.setSystemTime(new Date('2026-12-10T02:00:00Z')) // 10:00 北京

    const normal = mockRes()
    await handler(mockReq(), normal)
    expect(normal._status).toBe(200)
    expect(normal._body).toMatchObject({ ok: true, skipped: 'before_close', tradeDate: '2026-12-10' })

    const forced = mockRes()
    await handler(mockReq({ force: '1' }), forced)
    expect(forced._body).toMatchObject({ skipped: 'before_close' })

    expect(marketMock.fetchMarketData).not.toHaveBeenCalled()
  })

  it('收盘后抓取并跑回测；再调用按收盘后的成功跳过', async () => {
    vi.setSystemTime(new Date('2026-12-10T07:10:00Z')) // 15:10 北京

    const first = mockRes()
    await handler(mockReq({ batch: 'b1' }), first)
    expect(first._status).toBe(200)
    expect(first._body).toMatchObject({ ok: true, market_rows: 163, backtest_pairs: 5 })
    expect(marketMock.fetchMarketData).toHaveBeenCalledTimes(1)
    expect(marketMock.runBacktest).toHaveBeenCalledTimes(1)

    const second = mockRes()
    await handler(mockReq({ batch: 'b2' }), second)
    expect(second._body).toMatchObject({ ok: true, skipped: 'fresh (after close)' })
    expect(marketMock.fetchMarketData).toHaveBeenCalledTimes(1)
  })

  it('收盘前的成功不算收盘快照，收盘后仍会重新抓', async () => {
    vi.setSystemTime(new Date('2026-12-10T07:10:00Z'))
    // 上午 10:00 北京抓过一次，写入的是盘中价
    await insertRun('success', '2026-12-10T02:00:00.000Z')

    const res = mockRes()
    await handler(mockReq({ batch: 'b1' }), res)
    expect(res._body).toMatchObject({ ok: true, market_rows: 163 })
    expect(marketMock.fetchMarketData).toHaveBeenCalledTimes(1)
  })

  it('失败后 30 分钟内退避，过期后恢复重试', async () => {
    vi.setSystemTime(new Date('2026-12-10T07:10:00Z'))
    await insertRun('failed', '2026-12-10T07:00:00.000Z')

    const backingOff = mockRes()
    await handler(mockReq(), backingOff)
    expect(backingOff._body).toMatchObject({ ok: true, skipped: 'backoff' })
    expect(marketMock.fetchMarketData).not.toHaveBeenCalled()

    vi.setSystemTime(new Date('2026-12-10T07:41:00Z'))
    const resumed = mockRes()
    await handler(mockReq({ batch: 'b1' }), resumed)
    expect(resumed._body).toMatchObject({ ok: true, market_rows: 163 })
    expect(marketMock.fetchMarketData).toHaveBeenCalledTimes(1)
  })

  it('force=1 绕过退避，便于上游恢复后手动补抓', async () => {
    vi.setSystemTime(new Date('2026-12-10T07:10:00Z'))
    await insertRun('failed', '2026-12-10T07:00:00.000Z')

    const res = mockRes()
    await handler(mockReq({ force: '1', batch: 'manual' }), res)
    expect(res._body).toMatchObject({ ok: true, market_rows: 163 })
    expect(marketMock.fetchMarketData).toHaveBeenCalledTimes(1)
  })
})
