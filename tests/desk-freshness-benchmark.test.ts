import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

/**
 * 外盘新鲜度门槛、判断基准收益、过期状态与证据信源署名。
 * 使用临时 SQLite 与示例行情，不触网。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-freshness-test-'))
const failingFetch = (async () => new Response('', { status: 503 })) as typeof fetch

let demo: typeof import('../lib/cockpit/demo')
let engine: typeof import('../lib/desk/engine')
let overseas: typeof import('../lib/desk/overseas')
let repo: typeof import('../lib/desk/repo')
let dbModule: typeof import('../lib/db')
let prevTradeDate = ''
let refreshResult: Awaited<ReturnType<typeof import('../lib/desk/engine').refreshDesk>>

describe('desk freshness and benchmark', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    process.env.NEWS_DB_PATH = path.join(dir, 'desk-freshness.db')
    vi.resetModules()
    demo = await import('../lib/cockpit/demo')
    engine = await import('../lib/desk/engine')
    overseas = await import('../lib/desk/overseas')
    repo = await import('../lib/desk/repo')
    dbModule = await import('../lib/db')
    await demo.ensureCockpitDemoSeed()
    const db = await dbModule.getDb()
    const prev = await db.execute({
      sql: 'SELECT MAX(trade_date) AS d FROM trading_calendar WHERE trade_date < ? AND is_open = 1',
      args: [demo.DEMO_TRADE_DATE],
    })
    prevTradeDate = String(prev.rows[0]?.d || '')
    expect(prevTradeDate).toBeTruthy()
    // 先刷新前一交易日再刷新示例日，前一日的行业判断才有 1 日评估窗口。
    await engine.refreshDesk({ tradeDate: prevTradeDate, fetchImpl: failingFetch })
    refreshResult = await engine.refreshDesk({ tradeDate: demo.DEMO_TRADE_DATE, fetchImpl: failingFetch })
  })

  describe('isOverseasQuoteFresh', () => {
    const now = Date.parse('2026-10-22T12:00:00.000Z')
    const iso = (ms: number) => new Date(ms).toISOString()

    it('4 个日历日边界内新鲜，超过 1 毫秒即陈旧', () => {
      const fresh = { tradeTime: iso(now - 4 * 24 * 3600_000), fetchedAt: iso(now - 3600_000) }
      expect(overseas.isOverseasQuoteFresh(fresh, now)).toBe(true)
      expect(overseas.isOverseasQuoteFresh({ ...fresh, tradeTime: iso(now - 4 * 24 * 3600_000 - 1) }, now)).toBe(false)
    })

    it('抓取时间超过 48 小时即陈旧', () => {
      const fresh = { tradeTime: iso(now - 3600_000), fetchedAt: iso(now - 48 * 3600_000) }
      expect(overseas.isOverseasQuoteFresh(fresh, now)).toBe(true)
      expect(overseas.isOverseasQuoteFresh({ ...fresh, fetchedAt: iso(now - 48 * 3600_000 - 1) }, now)).toBe(false)
    })

    it('无法解析的时间一律视为陈旧', () => {
      expect(overseas.isOverseasQuoteFresh({ tradeTime: 'not-a-time', fetchedAt: iso(now) }, now)).toBe(false)
      expect(overseas.isOverseasQuoteFresh({ tradeTime: iso(now), fetchedAt: '' }, now)).toBe(false)
    })
  })

  it('市场判断证据署名示例信源，而不是硬编码 tushare', async () => {
    const db = await dbModule.getDb()
    const evidence = await db.execute({
      sql: 'SELECT id, source_id FROM judgment_evidence WHERE id IN (?, ?, ?)',
      args: [
        `mj:${demo.DEMO_TRADE_DATE}:breadth`,
        `mj:${demo.DEMO_TRADE_DATE}:turnover`,
        `mj:${demo.DEMO_TRADE_DATE}:index`,
      ],
    })
    expect(evidence.rows).toHaveLength(3)
    for (const row of evidence.rows) expect(row.source_id).toBe('demo-market')

    const judgment = await db.execute({
      sql: 'SELECT source_id FROM judgments WHERE id = ?',
      args: [`j:${demo.DEMO_TRADE_DATE}:market`],
    })
    expect(judgment.rows[0]?.source_id).toBe('demo-market')
  })

  it('判断评估写入上证指数基准收益', async () => {
    expect(refreshResult.evaluations).toBeGreaterThan(0)
    const db = await dbModule.getDb()
    const evaluations = await db.execute({
      sql: `SELECT judgment_id, benchmark_pct FROM judgment_evaluations
            WHERE eval_date = ? AND horizon_days = 1`,
      args: [demo.DEMO_TRADE_DATE],
    })
    expect(evaluations.rows.length).toBeGreaterThan(0)

    const bars = await db.execute({
      sql: `SELECT trade_date, close FROM market_bars
            WHERE code = '000001.SH' AND adjust_type = 'raw' AND trade_date IN (?, ?)`,
      args: [prevTradeDate, demo.DEMO_TRADE_DATE],
    })
    const closes = new Map<string, number>(
      bars.rows.map((row) => [String(row.trade_date), Number(row.close)] as [string, number]),
    )
    const start = closes.get(prevTradeDate)
    const end = closes.get(demo.DEMO_TRADE_DATE)
    if (start == null || end == null) throw new Error('缺少上证指数基准收盘价')
    const expected = Math.round((end / start - 1) * 100 * 100) / 100
    for (const row of evaluations.rows) {
      expect(row.benchmark_pct).not.toBeNull()
      expect(Number(row.benchmark_pct)).toBe(expected)
    }
  })

  it('基准收益缺失时，下一次刷新会回填且不改写已冻结的收益', async () => {
    const db = await dbModule.getDb()
    const cleared = await db.execute({
      sql: 'UPDATE judgment_evaluations SET benchmark_pct = NULL WHERE eval_date = ? AND horizon_days = 1',
      args: [demo.DEMO_TRADE_DATE],
    })
    expect(Number(cleared.rowsAffected)).toBeGreaterThan(0)

    await engine.refreshDesk({ tradeDate: demo.DEMO_TRADE_DATE, fetchImpl: failingFetch })

    const rows = await db.execute({
      sql: 'SELECT hit, return_pct, benchmark_pct FROM judgment_evaluations WHERE eval_date = ? AND horizon_days = 1',
      args: [demo.DEMO_TRADE_DATE],
    })
    expect(rows.rows.length).toBeGreaterThan(0)
    for (const row of rows.rows) {
      expect(row.benchmark_pct).not.toBeNull()
      expect(row.hit).not.toBeNull()
      expect(row.return_pct).not.toBeNull()
    }
  })

  it('过了复核日期的 open 判断在刷新后标记为过期', async () => {
    const db = await dbModule.getDb()
    await db.execute({
      sql: `INSERT INTO judgments
              (id, trade_date, kind, scope_key, industry, stance, confidence, score, headline, summary,
               drivers_json, risks_json, review_at, status, version, source_id, computed_at, is_demo)
            VALUES ('j:expired-test', '2026-09-30', 'market', 'market-expired-test', NULL, 'neutral', 'low', 0,
                    '过期测试判断', '过期测试摘要', '[]', '[]', '2026-10-01', 'open', 1, 'demo-market', ?, 0)`,
      args: [new Date().toISOString()],
    })
    await engine.refreshDesk({ tradeDate: demo.DEMO_TRADE_DATE, fetchImpl: failingFetch })
    const row = await db.execute({ sql: 'SELECT status FROM judgments WHERE id = ?', args: ['j:expired-test'] })
    expect(row.rows[0]?.status).toBe('expired')

    // 过期只影响复核状态，历史交易日的快照仍要可查。
    const snapshot = await repo.getDeskSnapshot('2026-09-30')
    expect(snapshot.market?.id).toBe('j:expired-test')
    expect(snapshot.market?.status).toBe('expired')
  })

  it('陈旧外盘只提示不参与打分', async () => {
    const db = await dbModule.getDb()
    const now = Date.now()
    const iso = (ms: number) => new Date(ms).toISOString()
    await db.execute({
      sql: `INSERT INTO overseas_quotes
              (symbol, trade_time, price, previous_close, change_pct, source_id, delay_minutes, is_demo, fetched_at)
            VALUES ('_SPX', ?, 5000, 5100, -5, 'cboe', 15, 0, ?)`,
      args: [iso(now - 10 * 24 * 3600_000), iso(now)],
    })
    await db.execute({
      sql: `INSERT INTO overseas_quotes
              (symbol, trade_time, price, previous_close, change_pct, source_id, delay_minutes, is_demo, fetched_at)
            VALUES ('_NDX', ?, 18000, 17730, 1.5, 'cboe', 15, 0, ?)`,
      args: [iso(now - 24 * 3600_000), iso(now)],
    })

    await engine.refreshDesk({ tradeDate: demo.DEMO_TRADE_DATE, fetchImpl: failingFetch })
    const freshQuote = await db.execute({
      sql: 'SELECT value, source_id FROM judgment_evidence WHERE id = ?',
      args: [`mj:${demo.DEMO_TRADE_DATE}:overseas`],
    })
    expect(freshQuote.rows[0]?.value).toBe('+1.5%（延迟行情）')
    expect(freshQuote.rows[0]?.source_id).toBe('cboe')
    const stale = await db.execute({
      sql: 'SELECT value, source_id FROM judgment_evidence WHERE id = ?',
      args: [`mj:${demo.DEMO_TRADE_DATE}:overseas-stale`],
    })
    // 文案要覆盖两个陈旧分支（交易时间超 4 天 / 抓取超 48 小时），并署名陈旧行情的信源。
    expect(stale.rows[0]?.value).toBe('1 条行情交易时间超 4 天或抓取超 48 小时')
    expect(stale.rows[0]?.source_id).toBe('cboe')
  })

  it('外盘均值恰为 0 时不再提示未纳入外盘方向', async () => {
    const db = await dbModule.getDb()
    const now = Date.now()
    const iso = (ms: number) => new Date(ms).toISOString()
    await db.execute({ sql: 'DELETE FROM overseas_quotes', args: [] })
    for (const [symbol, change] of [['_DJI', 2], ['_IXIC', -2]] as const) {
      await db.execute({
        sql: `INSERT INTO overseas_quotes
                (symbol, trade_time, price, previous_close, change_pct, source_id, delay_minutes, is_demo, fetched_at)
              VALUES (?, ?, 100, 100, ?, 'cboe', 15, 0, ?)`,
        args: [symbol, iso(now - 3600_000), change, iso(now)],
      })
    }
    await db.execute({
      sql: `INSERT INTO overseas_quotes
              (symbol, trade_time, price, previous_close, change_pct, source_id, delay_minutes, is_demo, fetched_at)
            VALUES ('_STALEZ', ?, 100, 105, -5, 'cboe', 15, 0, ?)`,
      args: [iso(now - 10 * 24 * 3600_000), iso(now)],
    })

    await engine.refreshDesk({ tradeDate: demo.DEMO_TRADE_DATE, fetchImpl: failingFetch })

    const evidence = await db.execute({
      sql: 'SELECT value FROM judgment_evidence WHERE id = ?',
      args: [`mj:${demo.DEMO_TRADE_DATE}:overseas`],
    })
    expect(evidence.rows[0]?.value).toBe('0%（延迟行情）')

    const judgment = await db.execute({
      sql: 'SELECT risks_json FROM judgments WHERE id = ?',
      args: [`j:${demo.DEMO_TRADE_DATE}:market`],
    })
    const risks = JSON.parse(String(judgment.rows[0]?.risks_json || '[]')) as string[]
    expect(risks.some((risk) => risk.includes('未纳入外盘方向'))).toBe(false)
  })

  afterAll(async () => {
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
