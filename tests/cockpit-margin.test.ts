import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

/**
 * 两融汇总的解析与聚合口径：元→亿元、负值/缺字段整行丢弃、
 * T-N 只用覆盖到的交易日历、分位样本不足不给数、成交额必须同日。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-margin-test-'))
let margin: typeof import('../lib/cockpit/sources/margin')
let repo: typeof import('../lib/cockpit/repo')
let registry: typeof import('../lib/cockpit/sources/registry')
let dbModule: typeof import('../lib/db')

const AS_OF = '2026-11-27'
const MARKET_DATE = '2026-11-30'

type FetchLike = typeof fetch

function response(payload: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as Response
}

const API_ROWS = [
  {
    DIM_DATE: '2026-11-26 00:00:00',
    RZYE: 2_105_578_910_371,
    RQYE: 29_063_306_261,
    RZRQYE: 2_134_642_216_632,
    RZMRE: 100_002_148_157,
    LTSZ: 84_056_396_362_208.97,
    RZYEZB: 2.50496,
  },
  {
    DIM_DATE: '2026-11-27 00:00:00',
    RZYE: 2_114_251_899_756,
    RQYE: 29_483_647_989,
    RZRQYE: 2_143_735_547_745,
    RZMRE: 183_901_364_868,
    LTSZ: 87_966_613_452_844.94,
    RZYEZB: 2.403471,
  },
]

function apiPayload(rows: unknown[] = API_ROWS) {
  return { success: true, code: 0, message: 'ok', result: { count: rows.length, data: rows } }
}

async function clearDatabase(): Promise<void> {
  const db = await dbModule.getDb()
  for (const table of [
    'margin_overview',
    'market_overview',
    'trading_calendar',
    'source_registry',
  ]) {
    await db.execute({ sql: `DELETE FROM ${table}`, args: [] })
  }
  await registry.ensureCockpitSources()
}

function dateBack(offsetDays: number): string {
  const d = new Date(`${AS_OF}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - offsetDays)
  return d.toISOString().slice(0, 10)
}

/** 130 个交易日：此前余额与买入额恒定，最后一天抬升，便于断言分位与 20 日均。 */
async function seedHistory(): Promise<void> {
  const db = await dbModule.getDb()
  const now = new Date().toISOString()
  const tx = await db.transaction('write')
  try {
    for (let offset = 129; offset >= 0; offset -= 1) {
      const date = dateBack(offset)
      const latest = offset === 0
      await tx.execute({
        sql: `INSERT INTO margin_overview
                (trade_date, financing_balance, securities_balance, total_balance, financing_buy,
                 circulating_mv, financing_pct, source_id, is_demo, fetched_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'eastmoney_margin', 0, ?, ?)`,
        args: latest
          ? [date, 21142.52, 294.84, 21437.36, 1839.01, 879666.13, 2.403471, now, now]
          : [date, 20800, 200, 21000, 1000, 880000, 2.36, now, now],
      })
    }
    await tx.execute({
      sql: `INSERT INTO market_overview
              (trade_date, breadth_json, turnover_json, source_id, is_demo, created_at)
            VALUES (?, '{}', ?, 'eastmoney', 0, ?)`,
      args: [AS_OF, JSON.stringify({ value: 23300, changePct: null }), now],
    })
    await tx.execute({
      sql: `INSERT INTO market_overview
              (trade_date, breadth_json, turnover_json, source_id, is_demo, created_at)
            VALUES (?, '{}', ?, 'eastmoney', 0, ?)`,
      args: [MARKET_DATE, JSON.stringify({ value: 21000, changePct: null }), now],
    })
    await tx.execute({
      sql: `INSERT INTO trading_calendar (trade_date, is_open, source_id, updated_at)
            VALUES (?, 1, 'eastmoney', ?)`,
      args: [MARKET_DATE, now],
    })
    await tx.commit()
  } catch (err) {
    try { await tx.rollback() } catch { /* tx 已关闭 */ }
    throw err
  }
}

describe('两融数据源', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    delete process.env.TUSHARE_TOKEN
    delete process.env.COCKPIT_DEMO
    process.env.NEWS_DB_PATH = path.join(dir, 'margin.db')
    vi.resetModules()
    dbModule = await import('../lib/db')
    margin = await import('../lib/cockpit/sources/margin')
    repo = await import('../lib/cockpit/repo')
    registry = await import('../lib/cockpit/sources/registry')
    await dbModule.getDb()
  })

  beforeEach(async () => {
    await clearDatabase()
  })

  afterAll(async () => {
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('解析时元转亿元、按日期升序，并丢弃缺字段或负值的行', () => {
    const rows = margin.parseMarginRows([
      ...API_ROWS,
      { DIM_DATE: '2026-11-25 00:00:00', RZYE: 1, RQYE: 1, RZRQYE: 2 }, // 缺 RZMRE
      { DIM_DATE: 'bad-date', RZYE: 1, RQYE: 1, RZRQYE: 2, RZMRE: 1 },
      {
        DIM_DATE: '2026-11-24 00:00:00',
        RZYE: -1,
        RQYE: 1,
        RZRQYE: 0,
        RZMRE: 1,
      },
    ])

    expect(rows.map((row) => row.tradeDate)).toEqual(['2026-11-26', AS_OF])
    expect(rows[1]).toMatchObject({
      financingBalance: 21142.52,
      securitiesBalance: 294.84,
      totalBalance: 21437.36,
      financingBuy: 1839.01,
      circulatingMv: 879666.13,
      financingPct: 2.403471,
    })
  })

  it('入库两融汇总并标记来源健康', async () => {
    const fetchImpl = vi.fn(async () => response(apiPayload())) as unknown as FetchLike

    const result = await margin.ingestMargin({ fetchImpl })

    expect(result.tradeDate).toBe(AS_OF)
    expect(result.rows).toBe(2)
    const calledUrl = String((fetchImpl as unknown as { mock: { calls: string[][] } }).mock.calls[0][0])
    expect(calledUrl).toContain('reportName=RPTA_RZRQ_LSHJ')
    expect(calledUrl).toContain('pageSize=800')

    const db = await dbModule.getDb()
    const saved = await db.execute({
      sql: `SELECT financing_balance, total_balance, financing_buy
            FROM margin_overview WHERE trade_date = ?`,
      args: [AS_OF],
    })
    expect(saved.rows[0]).toMatchObject({
      financing_balance: 21142.52,
      total_balance: 21437.36,
      financing_buy: 1839.01,
    })

    const source = await db.execute({
      sql: 'SELECT enabled, last_success_at, last_error FROM source_registry WHERE id = ?',
      args: ['eastmoney_margin'],
    })
    expect(Number(source.rows[0]?.enabled)).toBe(1)
    expect(source.rows[0]?.last_success_at).toBeTruthy()
    expect(source.rows[0]?.last_error).toBeNull()
  })

  it('接口失败时抛错并记录来源失败，不写半截数据', async () => {
    const fetchImpl = vi.fn(async () => response({
      success: false,
      message: 'boom',
      result: null,
    })) as unknown as FetchLike

    await expect(margin.ingestMargin({ fetchImpl })).rejects.toThrow('两融接口返回失败')

    const db = await dbModule.getDb()
    const count = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM margin_overview', args: [] })
    expect(Number(count.rows[0]?.n)).toBe(0)
    const source = await db.execute({
      sql: 'SELECT last_error, consecutive_failures FROM source_registry WHERE id = ?',
      args: ['eastmoney_margin'],
    })
    expect(source.rows[0]?.last_error).toContain('两融接口返回失败')
    expect(Number(source.rows[0]?.consecutive_failures)).toBe(1)
  })

  it('聚合：分位、20 日变化、20 日均买入、同日成交占比与 T-1 标注', async () => {
    await seedHistory()

    const view = await repo.getLeverageView()

    expect(view).not.toBeNull()
    expect(view).toMatchObject({
      asOf: AS_OF,
      asOfLag: 1,
      stale: false,
      totalBalance: 21437.36,
      financingBalance: 21142.52,
      securitiesBalance: 294.84,
      securitiesSharePct: 1.38,
      totalPctOfCirculating: 2.44,
      financingPctOfCirculating: 2.4,
      percentile3y: 100,
      change5d: 2.08,
      change20d: 2.08,
      financingBuy: 1839.01,
      financingBuy20dAvg: 1000,
      financingBuyVs20dAvg: 83.9,
      financingBuyRatio: 7.89,
    })
    expect(view?.series).toHaveLength(20)
    expect(view?.series[19]).toEqual({ date: AS_OF, value: 21437.36 })
    expect(view?.source.name).toBe('东方财富（两融汇总）')
  })

  it('同日成交额未入库时占比为 null，并回落到最新行情日标注滞后', async () => {
    await seedHistory()
    const db = await dbModule.getDb()
    await db.execute({
      sql: 'DELETE FROM market_overview WHERE trade_date = ?',
      args: [AS_OF],
    })

    const view = await repo.getLeverageView()
    expect(view?.financingBuyRatio).toBeNull()
    expect(view?.asOfLag).toBe(1)
  })

  it('交易日历缺覆盖时不猜 T-N，只按日历日判断是否滞后', async () => {
    await seedHistory()
    const db = await dbModule.getDb()
    await db.execute({ sql: 'DELETE FROM trading_calendar', args: [] })

    const view = await repo.getLeverageView()
    expect(view?.asOfLag).toBeNull()
    expect(view?.stale).toBe(false)
  })

  it('没有两融数据时返回 null，不伪造 0', async () => {
    await expect(repo.getLeverageView()).resolves.toBeNull()
  })

  it('早晨抓取以上一开市日判定是否已披露：未到 T-1 不算完成', async () => {
    const db = await dbModule.getDb()
    const now = new Date().toISOString()
    await db.execute({
      sql: `INSERT INTO trading_calendar (trade_date, is_open, source_id, updated_at)
            VALUES (?, 1, 'eastmoney', ?)`,
      args: [AS_OF, now],
    })
    const today = '2026-11-30'

    const fresh = await margin.ingestMarginIfPublished(today, {
      fetchImpl: vi.fn(async () => response(apiPayload())) as unknown as FetchLike,
    })
    expect(fresh).toEqual({ updated: true, tradeDate: AS_OF, expected: AS_OF })

    const stale = await margin.ingestMarginIfPublished(today, {
      fetchImpl: vi.fn(async () => response(apiPayload([API_ROWS[0]]))) as unknown as FetchLike,
    })
    expect(stale).toEqual({
      updated: false,
      tradeDate: '2026-11-26',
      expected: AS_OF,
    })
  })
})
