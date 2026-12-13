import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

/**
 * 盘中口径：live=true 时晚于日线的快照覆盖持仓/自选/个股的最新价；
 * live=false（远端库/默认）与收盘后入库的日线保持收盘价，避免两套口径漂移。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-live-pricing-test-'))
let repo: typeof import('../lib/cockpit/repo')
let dbModule: typeof import('../lib/db')

// 日期与时刻都按上海时区构造，测试不依赖运行时钟的秒级位置
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
const yesterday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' })
  .format(new Date(Date.now() - 86_400_000))
const at = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+08:00`).toISOString()

const QUOTE_1569 = {
  code: '600519.SH',
  price: 1620,
  previousClose: 1600,
  changePct: 1.25,
  tradeTime: at(today, '09:35'),
}
const QUOTE_0001 = {
  code: '000001.SZ',
  price: 12.8,
  previousClose: 12.5,
  changePct: 2.4,
  tradeTime: at(today, '15:00'),
}
const QUOTE_3007 = {
  code: '300750.SZ',
  price: 225,
  previousClose: 220,
  changePct: 2.27,
  tradeTime: at(yesterday, '15:00'),
}

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = path.join(dir, 'live-pricing.db')
  vi.resetModules()
  dbModule = await import('../lib/db')
  repo = await import('../lib/cockpit/repo')
  const db = await dbModule.getDb()
  const now = new Date().toISOString()

  for (const [id, name, tier] of [
    ['test_bar_source', '测试日线源', 1],
    ['test_quote_source', '测试快照源', 2],
  ] as const) {
    await db.execute({
      sql: `INSERT INTO source_registry (id, name, tier, kind, enabled, created_at)
            VALUES (?, ?, ?, 'exchange', 1, ?)`,
      args: [id, name, tier, now],
    })
  }
  for (const [code, name, industry] of [
    ['600519.SH', '贵州茅台', '食品饮料'],
    ['000001.SZ', '平安银行', '银行'],
    ['300750.SZ', '宁德时代', '电力设备'],
    ['601318.SH', '中国平安', '非银金融'],
    ['600036.SH', '招商银行', '银行'],
  ] as const) {
    await db.execute({
      sql: `INSERT INTO symbols (code, name, exchange, industry_l1, source_id, updated_at)
            VALUES (?, ?, 'SSE', ?, 'test_bar_source', ?)`,
      args: [code, name, industry, now],
    })
    await db.execute({
      sql: 'INSERT INTO watchlist_items (code, note, created_at) VALUES (?, NULL, ?)',
      args: [code, now],
    })
  }
  await db.execute({
    sql: `INSERT INTO portfolio_accounts (id, name, currency, created_at)
          VALUES ('acc-live', '测试账户', 'CNY', ?)`,
    args: [now],
  })

  const bars = [
    { code: '600519.SH', tradeDate: yesterday, close: 1580, fetchedAt: at(yesterday, '15:05') },
    { code: '600519.SH', tradeDate: today, close: 1600, fetchedAt: at(today, '08:00') },
    // 收盘后入库的官方收盘价晚于 15:00 快照 → 日线应胜出
    { code: '000001.SZ', tradeDate: today, close: 12.5, fetchedAt: at(today, '15:05') },
    // 快照来自更早的交易日 → 日线应胜出
    { code: '300750.SZ', tradeDate: today, close: 220, fetchedAt: at(today, '08:00') },
    { code: '601318.SH', tradeDate: today, close: 50, fetchedAt: at(today, '08:00') },
    { code: '600036.SH', tradeDate: today, close: 30, fetchedAt: at(today, '08:00') },
  ]
  for (const code of ['600519.SH', '000001.SZ', '300750.SZ']) {
    await db.execute({
      sql: `INSERT INTO positions (account_id, code, shares, avg_cost_cents, updated_at)
            VALUES ('acc-live', ?, 100, 100000, ?)`,
      args: [code, now],
    })
  }
  for (const bar of bars) {
    await db.execute({
      sql: `INSERT INTO market_bars (code, trade_date, close, adjust_type, source_id, fetched_at)
            VALUES (?, ?, ?, 'raw', 'test_bar_source', ?)`,
      args: [bar.code, bar.tradeDate, bar.close, bar.fetchedAt],
    })
  }
  for (const quote of [QUOTE_1569, QUOTE_0001, QUOTE_3007]) {
    await db.execute({
      sql: `INSERT INTO realtime_quotes
              (code, name, price, previous_close, change_pct, trade_time, delay_seconds, source_id, fetched_at, is_demo)
            VALUES (?, NULL, ?, ?, ?, ?, 15, 'test_quote_source', ?, 0)`,
      args: [quote.code, quote.price, quote.previousClose, quote.changePct, quote.tradeTime, now],
    })
  }
  // 缺 change_pct 的快照靠昨收推导；脏文本不能被当成 0
  await db.execute({
    sql: `INSERT INTO realtime_quotes
            (code, name, price, previous_close, change_pct, trade_time, delay_seconds, source_id, fetched_at, is_demo)
          VALUES (?, NULL, ?, ?, ?, ?, 15, 'test_quote_source', ?, 0)`,
    args: ['601318.SH', 51, 50, null, at(today, '09:35'), now],
  })
  await db.execute({
    sql: `INSERT INTO realtime_quotes
            (code, name, price, previous_close, change_pct, trade_time, delay_seconds, source_id, fetched_at, is_demo)
          VALUES (?, NULL, ?, ?, ?, ?, 15, 'test_quote_source', ?, 0)`,
    args: ['600036.SH', 31, null, 'oops', at(today, '09:35'), now],
  })
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('盘中价覆盖', () => {
  it('持仓：晚于日线的快照覆盖估值，来源换成快照源', async () => {
    const live = await repo.getPortfolio({ live: true })
    const quote = live.positions.find((item) => item.code === '600519.SH')
    expect(quote?.price).toBe(1620)
    expect(quote?.source?.id).toBe('test_quote_source')
    // 来源芯片展示的是上海时间，不是 ISO 原文
    expect(quote?.source?.asOf).toBe(`${today} 09:35`)

    const closed = live.positions.find((item) => item.code === '000001.SZ')
    expect(closed?.price).toBe(12.5)
    expect(closed?.source?.id).toBe('test_bar_source')

    const stale = live.positions.find((item) => item.code === '300750.SZ')
    expect(stale?.price).toBe(220)
  })

  it('持仓：live=false 时忽略盘中快照', async () => {
    const web = await repo.getPortfolio()
    expect(web.positions.find((item) => item.code === '600519.SH')?.price).toBe(1600)
    expect(web.positions.find((item) => item.code === '600519.SH')?.source?.id)
      .toBe('test_bar_source')
  })

  it('自选：live=true 覆盖价格与涨跌，默认保持收盘价', async () => {
    const live = await repo.getWatchlist({ live: true })
    const quote = live.find((item) => item.code === '600519.SH')
    expect(quote?.price).toBe(1620)
    expect(quote?.changePct).toBe(1.25)
    expect(quote?.source?.id).toBe('test_quote_source')

    const web = await repo.getWatchlist()
    expect(web.find((item) => item.code === '600519.SH')?.price).toBe(1600)
    // Web 涨跌按日线收盘算（1.27%），快照的 1.25% 不应泄漏
    expect(web.find((item) => item.code === '600519.SH')?.changePct).toBe(1.27)
  })

  it('注明计价来源时间：快照给行情时分，日线给交易日', async () => {
    const watchlist = await repo.getWatchlist({ live: true })
    const live = watchlist.find((item) => item.code === '600519.SH')
    expect(live?.priceAt).toBe(QUOTE_1569.tradeTime)
    expect(live?.priceDate).toBe(today)

    // 收盘后入库的日线胜出时不能挂快照时间，否则会被当成盘中价
    const closed = watchlist.find((item) => item.code === '000001.SZ')
    expect(closed?.priceAt).toBeUndefined()
    expect(closed?.priceDate).toBe(today)

    const portfolio = await repo.getPortfolio({ live: true })
    expect(portfolio.positions.find((item) => item.code === '600519.SH')?.priceAt)
      .toBe(QUOTE_1569.tradeTime)
    expect(portfolio.positions.find((item) => item.code === '000001.SZ')?.priceAt).toBeUndefined()

    const web = await repo.getWatchlist()
    expect(web.find((item) => item.code === '600519.SH')?.priceAt).toBeUndefined()
    expect(web.find((item) => item.code === '600519.SH')?.priceDate).toBe(today)
  })

  it('快照缺涨跌时按昨收推导，脏值不当成 0', async () => {
    const live = await repo.getWatchlist({ live: true })
    expect(live.find((item) => item.code === '601318.SH')?.changePct).toBe(2)
    expect(live.find((item) => item.code === '600036.SH')?.changePct).toBeNull()

    const detail = await repo.getStockDetail('601318.SH', { live: true })
    expect(detail?.changePct).toBe(2)
  })

  it('个股：live=true 标记 priceSource，默认不标记', async () => {
    const live = await repo.getStockDetail('600519.SH', { live: true })
    expect(live?.price).toBe(1620)
    expect(live?.changePct).toBe(1.25)
    expect(live?.priceSource?.id).toBe('test_quote_source')
    expect(live?.asOf).toBe(QUOTE_1569.tradeTime)
    // 证据链里的“收盘”仍按日线口径，不被快照改写
    expect(live?.evidence.some((item) => item.label.includes('收盘 1600.00'))).toBe(true)

    const web = await repo.getStockDetail('600519.SH')
    expect(web?.price).toBe(1600)
    expect(web?.priceSource).toBeUndefined()

    const closed = await repo.getStockDetail('000001.SZ', { live: true })
    expect(closed?.price).toBe(12.5)
    expect(closed?.priceSource).toBeUndefined()
  })

  it('6 位裸代码自动补齐市场后缀（Agent 常按名称直接给代码）', async () => {
    const detail = await repo.getStockDetail('600519')
    expect(detail?.code).toBe('600519.SH')
    expect(detail?.name).toBe('贵州茅台')

    expect(await repo.getStockDetail('不是代码')).toBeNull()
  })
})
