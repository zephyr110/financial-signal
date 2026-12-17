import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { DEFAULT_PAPER_POLICY } from '../lib/paper/policy'

/**
 * v29：旧实验的基准 H00300 统一到上证指数 000001.SH；
 * paper_nav 里空 close 的基准快照用 market_bars 回填（append-only 表靠事务内临时移触发器）。
 * 同时验证读时兜底与重置时协议/基线写回规范值。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-bench-mig-'))
const FILE = path.join(dir, 'paper.db')
const INITIAL = 20_000_000
const NOW = '2026-12-18T08:00:00.000Z'

const TARGET = '000001.SH'
const CANONICAL_PROTOCOL_BENCHMARK = {
  code: TARGET,
  basis: 'price_index',
  note: '价格指数，不含股息',
}

let experimentId = ''
let userId = ''
let shadowId = ''
let db2: any

function loadFresh() {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = FILE
  vi.resetModules()
  return import('../lib/db')
}

async function insertBar(db: any, tradeDate: string, close: number) {
  await db.execute({
    sql: `INSERT INTO market_bars
      (code, trade_date, open, high, low, close, volume, amount, adj_factor, adjust_type,
       source_id, fetched_at, is_demo)
      VALUES (?, ?, ?, ?, ?, ?, 1000000, 5000000000, 1, 'raw', 'test', ?, 0)`,
    args: [TARGET, tradeDate, close, close + 5, close - 5, close, NOW],
  })
}

beforeAll(async () => {
  const dbMod = await loadFresh()
  const db = await dbMod.getDb()
  const repo = await import('../lib/paper/repo')

  const created = await repo.createPaperExperiment({
    name: '旧基准实验',
    protocolVersion: 'v1',
    benchmarkCode: 'H00300',
    initialCashCents: INITIAL,
    policy: DEFAULT_PAPER_POLICY,
    startedAt: '2026-12-14T00:00:00.000Z',
    plannedEndAt: '2027-12-01T00:00:00.000Z',
    protocol: { version: 'paper-protocol-v2', benchmark: { code: 'H00300', basis: 'total_return_index' } },
    baseline: { benchmarkCode: 'H00300', benchmarkBasis: 'total_return_index', initialCashCents: INITIAL },
    now: '2026-12-14T00:00:00.000Z',
  })
  experimentId = created.experiment.id
  userId = created.accounts.find((a) => a.kind === 'user')!.id
  shadowId = created.accounts.find((a) => a.kind === 'shadow')!.id

  await insertBar(db, '2026-12-14', 3632.59)
  await insertBar(db, '2026-12-15', 3627.56)
  await insertBar(db, '2026-12-16', 3622.14)
  await insertBar(db, '2026-12-17', 3616.042)
  await insertBar(db, '2026-12-18', 3600.0)

  await repo.recordPaperNav({
    accountId: userId,
    tradeDate: '2026-12-15',
    cashCents: INITIAL,
    marketValueCents: 0,
    totalEquityCents: INITIAL,
    benchmark: {
      code: TARGET,
      closeCents: 362756,
      prevCloseCents: 363259,
      returnBp: -14,
      basis: 'close',
    },
    now: NOW,
  })
  for (const tradeDate of ['2026-12-16', '2026-12-17']) {
    await repo.recordPaperNav({
      accountId: userId,
      tradeDate,
      cashCents: INITIAL,
      marketValueCents: 0,
      totalEquityCents: INITIAL,
      benchmark: { code: 'H00300', closeCents: null, prevCloseCents: null, returnBp: null, basis: 'close' },
      now: NOW,
    })
  }
  await repo.recordPaperNav({
    accountId: shadowId,
    tradeDate: '2026-12-17',
    cashCents: INITIAL,
    marketValueCents: 0,
    totalEquityCents: INITIAL,
    // 旧指数下的非空错误点位：迁移换基准代码后必须按上证指数重算，不能保留旧值。
    benchmark: { code: 'H00300', closeCents: 999999, prevCloseCents: 999001, returnBp: 12, basis: 'close' },
    now: NOW,
  })
  await repo.recordPaperNav({
    accountId: shadowId,
    tradeDate: '2026-12-20',
    cashCents: INITIAL,
    marketValueCents: 0,
    totalEquityCents: INITIAL,
    // 当天没有行情：回填应沿用上一交易日（12-18）收盘，而不是留 null。
    benchmark: { code: 'H00300', closeCents: null, prevCloseCents: null, returnBp: null, basis: 'close' },
    now: NOW,
  })

  // 模拟未跑 v29 的旧库：删掉版本记录后重开连接，迁移应重新执行。
  await db.execute({ sql: 'DELETE FROM schema_migrations WHERE version >= 29', args: [] })
  await db.close()
  const dbMod2 = await loadFresh()
  db2 = await dbMod2.getDb()
})

afterAll(async () => {
  await db2?.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('v29 模拟盘基准归一与快照回填', () => {
  it('实验基准、协议与基线 JSON 全部改写为 000001.SH 价格指数', async () => {
    const r = await db2.execute({
      sql: 'SELECT benchmark_code, protocol_json, baseline_json FROM paper_experiments WHERE id = ?',
      args: [experimentId],
    })
    expect(r.rows[0].benchmark_code).toBe(TARGET)
    const protocol = JSON.parse(String(r.rows[0].protocol_json))
    expect(protocol.benchmark).toEqual(CANONICAL_PROTOCOL_BENCHMARK)
    expect(protocol.version).toBe('paper-protocol-v2')
    const baseline = JSON.parse(String(r.rows[0].baseline_json))
    expect(baseline.benchmarkCode).toBe(TARGET)
    expect(baseline.benchmarkBasis).toBe('price_index')
    expect(baseline.initialCashCents).toBe(INITIAL)
  })

  it('空基准快照用上证指数行情回填，正确的旧行保持不变', async () => {
    const r = await db2.execute({
      sql: 'SELECT trade_date, benchmark_json FROM paper_nav WHERE account_id = ? ORDER BY trade_date',
      args: [userId],
    })
    expect(r.rows.map((row) => String(row.trade_date))).toEqual(['2026-12-15', '2026-12-16', '2026-12-17'])
    expect(JSON.parse(String(r.rows[0].benchmark_json))).toEqual({
      code: TARGET,
      closeCents: 362756,
      prevCloseCents: 363259,
      returnBp: -14,
      basis: 'close',
    })
    expect(JSON.parse(String(r.rows[1].benchmark_json))).toEqual({
      code: TARGET,
      closeCents: 362214,
      prevCloseCents: 362756,
      returnBp: -15,
      basis: 'close',
    })
    expect(JSON.parse(String(r.rows[2].benchmark_json))).toEqual({
      code: TARGET,
      closeCents: 361604,
      prevCloseCents: 362214,
      returnBp: -17,
      basis: 'close',
    })

    const shadow = await db2.execute({
      sql: "SELECT benchmark_json FROM paper_nav WHERE account_id = ? AND trade_date = '2026-12-17'",
      args: [shadowId],
    })
    expect(JSON.parse(String(shadow.rows[0].benchmark_json))).toEqual({
      code: TARGET,
      closeCents: 361604,
      prevCloseCents: 362214,
      returnBp: -17,
      basis: 'close',
    })

    const gap = await db2.execute({
      sql: "SELECT benchmark_json FROM paper_nav WHERE account_id = ? AND trade_date = '2026-12-20'",
      args: [shadowId],
    })
    expect(JSON.parse(String(gap.rows[0].benchmark_json))).toEqual({
      code: TARGET,
      closeCents: 360000,
      prevCloseCents: 361604,
      returnBp: -44,
      basis: 'close',
    })
  })

  it('append-only 触发器在迁移后恢复', async () => {
    await expect(
      db2.execute({
        sql: "UPDATE paper_nav SET cash_cents = cash_cents WHERE account_id = ? AND trade_date = '2026-12-16'",
        args: [userId],
      }),
    ).rejects.toThrow(/append-only/)
  })

  it('总览净值序列对未回填的空 close 仍用行情兜底', async () => {
    const repo2 = await import('../lib/paper/repo')
    await repo2.recordPaperNav({
      accountId: userId,
      tradeDate: '2026-12-18',
      cashCents: INITIAL,
      marketValueCents: 0,
      totalEquityCents: INITIAL,
      benchmark: {},
      now: NOW,
    })
    await repo2.recordPaperNav({
      accountId: userId,
      tradeDate: '2026-12-19',
      cashCents: INITIAL,
      marketValueCents: 0,
      totalEquityCents: INITIAL,
      benchmark: {},
      now: NOW,
    })
    const summaryMod = await import('../lib/paper/summary')
    const summary = await summaryMod.buildPaperSummary({ now: NOW })
    const series = summary.nav.series
    const byDate = new Map(series.map((p) => [p.tradeDate, p]))
    expect(byDate.get('2026-12-16')?.benchmarkCloseCents).toBe(362214)
    expect(byDate.get('2026-12-18')?.benchmarkCloseCents).toBe(360000)
    // 12-19 没有行情，兜底取 <= 当日的最近收盘（12-18），不能因为精确匹配缺失而变 null。
    expect(byDate.get('2026-12-19')?.benchmarkCloseCents).toBe(360000)
  })

  it('重置时即使基准未变也把旧协议/基线写回规范值', async () => {
    // 制造「benchmark_code 已是 000001.SH，但 JSON 仍残留 H00300」的脏协议
    await db2.execute({
      sql: 'UPDATE paper_experiments SET protocol_json = ?, baseline_json = ? WHERE id = ?',
      args: [
        JSON.stringify({ version: 'paper-protocol-v2', benchmark: { code: 'H00300', basis: 'total_return_index' } }),
        JSON.stringify({ benchmarkCode: 'H00300', benchmarkBasis: 'total_return_index', initialCashCents: INITIAL }),
        experimentId,
      ],
    })
    const lifecycle = await import('../lib/paper/experiment')
    const result = await lifecycle.resetPaperExperiment({ experimentId, now: NOW })
    const protocol = JSON.parse(result.created.experiment.protocolJson)
    expect(protocol.benchmark).toEqual(CANONICAL_PROTOCOL_BENCHMARK)
    const baseline = JSON.parse(result.created.experiment.baselineJson)
    expect(baseline.benchmarkCode).toBe(TARGET)
    expect(baseline.benchmarkBasis).toBe('price_index')
    // 列值已是新基准但 JSON 内容被归一：也要刷新 lockedAt 并在审计里记下旧基准。
    expect(protocol.lockedAt).toBe(NOW)
    const auditR = await db2.execute({
      sql: "SELECT payload_json FROM paper_audit_log WHERE action = 'experiment.reset' AND entity_id = ? ORDER BY id DESC LIMIT 1",
      args: [experimentId],
    })
    const payload = JSON.parse(String(auditR.rows[0].payload_json))
    expect(payload.benchmarkCodeFrom).toBe('H00300')
    expect(payload.benchmarkCodeTo).toBe(TARGET)
  })

  it('再次重跑迁移幂等：版本回到 29，数据不变，触发器仍在', async () => {
    await db2.execute({ sql: 'DELETE FROM schema_migrations WHERE version >= 29', args: [] })
    await db2.close()
    const dbMod3 = await loadFresh()
    const db3 = await dbMod3.getDb()
    const version = await db3.execute({ sql: 'SELECT MAX(version) AS v FROM schema_migrations', args: [] })
    expect(Number(version.rows[0].v)).toBe(29)
    const nav = await db3.execute({
      sql: "SELECT benchmark_json FROM paper_nav WHERE account_id = ? AND trade_date = '2026-12-16'",
      args: [userId],
    })
    expect(JSON.parse(String(nav.rows[0].benchmark_json)).closeCents).toBe(362214)
    await expect(
      db3.execute({
        sql: "UPDATE paper_nav SET cash_cents = cash_cents WHERE account_id = ? AND trade_date = '2026-12-16'",
        args: [userId],
      }),
    ).rejects.toThrow(/append-only/)
    db2 = db3
  })
})
