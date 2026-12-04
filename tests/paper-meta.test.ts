import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, afterAll, vi } from 'vitest'

/**
 * 标的元数据 SCD2 同步：同日重复同步（盘中补数让 listed_at 变化）不能把当天唯一版本关掉，
 * 否则 loadMeta 取不到 meta，全部卡片降级为观察。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-meta-test-'))
const NOW = '2026-11-20T08:00:00.000Z'

async function boot(tag: string) {
  process.env.NEWS_DB_PATH = path.join(dir, `${tag}-${Date.now()}.db`)
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  vi.resetModules()
  const dbMod = await import('../lib/db')
  const meta = await import('../lib/paper/meta')
  const db = await dbMod.getDb()
  return { db, meta }
}

async function addBar(db: any, date: string) {
  await db.execute({
    sql: `INSERT INTO market_bars (code, trade_date, close, adjust_type, source_id, fetched_at, is_demo)
          VALUES ('600519.SH', ?, 1000, 'raw', 'test', ?, 0)`,
    args: [date, NOW],
  })
}

async function seed(db: any) {
  await db.execute({
    sql: `INSERT INTO paper_policy_versions (version, policy_json, policy_hash, is_active, created_at)
          VALUES ('p1', '{}', 'h1', 1, ?)`,
    args: [NOW],
  })
  await db.execute({
    sql: `INSERT INTO paper_experiments
          (id, name, protocol_version, policy_version, benchmark_code, initial_cash_cents, status, created_at, updated_at)
          VALUES ('e1', 'demo', 'v1', 'p1', 'H00300', 50000000, 'active', ?, ?)`,
    args: [NOW, NOW],
  })
  await db.execute({
    sql: `INSERT INTO paper_universe (experiment_id, symbol_code, source, reason, added_at)
          VALUES ('e1', '600519.SH', 'system', 'test', ?)`,
    args: [NOW],
  })
  await db.execute({
    sql: `INSERT INTO symbols (code, name, exchange, industry_l1, source_id, updated_at)
          VALUES ('600519.SH', '贵州茅台', 'SSE', '白酒', 'test', ?)`,
    args: [NOW],
  })
  await addBar(db, '2026-11-20')
  await addBar(db, '2026-11-21')
}

describe('paper_symbol_meta 同步', () => {
  it('同日重复同步覆盖当日版本且保持开放', async () => {
    const { db, meta } = await boot('same-day')
    await seed(db)

    const first = await meta.syncPaperSymbolMeta({ tradeDate: '2026-12-01', experimentId: 'e1' })
    expect(first.inserted).toBe(1)

    // 盘中补数把最早日线提前，meta_hash 变化 → 同日再同步
    await addBar(db, '2026-07-01')
    const second = await meta.syncPaperSymbolMeta({ tradeDate: '2026-12-01', experimentId: 'e1' })
    expect(second.inserted).toBe(1)
    expect(second.closed).toBe(0)

    const rows = await db.execute({
      sql: `SELECT valid_from, valid_to, listed_at FROM paper_symbol_meta
            WHERE symbol_code = '600519.SH'`,
      args: [],
    })
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0].valid_to).toBeNull()
    expect(rows.rows[0].listed_at).toBe('2026-07-01')

    // loadMeta 同款条件当天必须取得到
    const hit = await db.execute({
      sql: `SELECT 1 FROM paper_symbol_meta
            WHERE symbol_code = '600519.SH' AND valid_from <= '2026-12-01'
              AND (valid_to IS NULL OR valid_to >= '2026-12-01')`,
      args: [],
    })
    expect(hit.rows).toHaveLength(1)
  })

  it('跨日变更正常关闭旧版本并开新版本', async () => {
    const { db, meta } = await boot('cross-day')
    await seed(db)

    await meta.syncPaperSymbolMeta({ tradeDate: '2026-12-01', experimentId: 'e1' })
    await addBar(db, '2026-07-01')
    const res = await meta.syncPaperSymbolMeta({ tradeDate: '2026-12-02', experimentId: 'e1' })
    expect(res.closed).toBe(1)

    const rows = await db.execute({
      sql: `SELECT valid_from, valid_to FROM paper_symbol_meta
            WHERE symbol_code = '600519.SH' ORDER BY valid_from`,
      args: [],
    })
    expect(rows.rows.map((row) => [row.valid_from, row.valid_to])).toEqual([
      ['2026-12-01', '2026-12-01'],
      ['2026-12-02', null],
    ])
  })

  it('基金元数据取自 fund_basics：按基金类型分组、20% 限幅与 100 份整手', async () => {
    const { db, meta } = await boot('fund')
    await seed(db)
    // 默认基金池里的两只；缺 fund_basics 的其余基金会跳过而不是报错。
    await db.execute({
      sql: `INSERT INTO fund_basics
        (code, name, fund_type, invest_type, market, benchmark, list_date, delist_date, source_id, updated_at)
        VALUES ('588000.SH', '科创50ETF', '股票型', '宽基指数', 'E', '上证科创板50成份指数', '2020-11-16', NULL, 'tushare', ?)`,
      args: [NOW],
    })
    await db.execute({
      sql: `INSERT INTO fund_basics
        (code, name, fund_type, invest_type, market, benchmark, list_date, delist_date, source_id, updated_at)
        VALUES ('518880.SH', '黄金ETF', '商品型', '商品', 'E', '上海黄金交易所Au99.99现货实盘合约', '2013-07-18', NULL, 'tushare', ?)`,
      args: [NOW],
    })

    const res = await meta.syncPaperSymbolMeta({ tradeDate: '2026-12-01', experimentId: 'e1' })
    expect(res.inserted).toBe(3)
    expect(res.skipped.some((s) => s.symbolCode === '510300.SH' && s.reason.includes('fund_basics'))).toBe(true)

    const fund = await db.execute({
      sql: `SELECT name, board, industry_code, industry_name, lot_size, limit_pct_bp,
                   listed_at, is_st, source_id
            FROM paper_symbol_meta WHERE symbol_code = '588000.SH'`,
      args: [],
    })
    expect(fund.rows[0]).toMatchObject({
      name: '科创50ETF',
      board: 'fund_sh',
      industry_code: '基金:宽基指数',
      lot_size: 100,
      limit_pct_bp: 2000,
      listed_at: '2020-11-16',
      is_st: 0,
      source_id: 'fund_basic',
    })

    const gold = await db.execute({
      sql: 'SELECT limit_pct_bp FROM paper_symbol_meta WHERE symbol_code = ?',
      args: ['518880.SH'],
    })
    expect(Number(gold.rows[0].limit_pct_bp)).toBe(1000)
  })
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})
