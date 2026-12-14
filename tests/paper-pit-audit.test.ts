import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { DEFAULT_PAPER_POLICY } from '../lib/paper/policy'

/**
 * 前视审计：未来新闻/公告、未来 K 线、未来涨跌停/停牌/元数据
 * 都不能改变历史时点的决策输入（特征包、结算输入、agent 上下文）与事后评估结果。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-pit-audit-test-'))
const SYMBOL_A = '600000.SH'
const SYMBOL_B = '600004.SH'
const BENCH = '000001.SH'
const D1 = '2026-06-01'
const D2 = '2026-06-02'
const D3 = '2026-06-03'
const NOW = `${D1}T08:00:00.000Z`
const EVAL_NOW = `${D2}T10:00:00.000Z`
const INITIAL = 50_000_000

let db: any
let repo: typeof import('../lib/paper/repo')
let features: typeof import('../lib/paper/features')
let agent: typeof import('../lib/paper/agent')
let experimentId = ''
let userId = ''

function barDays(end: string, count: number): string[] {
  const dates: string[] = []
  const cursor = new Date(`${end}T00:00:00Z`)
  while (dates.length < count) {
    const dow = cursor.getUTCDay()
    if (dow !== 0 && dow !== 6) dates.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  return dates.reverse()
}

async function insertBar(
  code: string,
  tradeDate: string,
  open: number,
  close: number,
  high = Math.max(open, close),
  low = Math.min(open, close),
) {
  await db.execute({
    sql: `INSERT INTO market_bars
      (code, trade_date, open, high, low, close, volume, amount, adj_factor, adjust_type, source_id, fetched_at, is_demo)
      VALUES (?, ?, ?, ?, ?, ?, 1000000, 500000000, 1, 'raw', 'test', ?, 0)`,
    args: [code, tradeDate, open, high, low, close, NOW],
  })
}

async function insertMetaRow(code: string, validFrom: string, name: string, isSt = false) {
  await db.execute({
    sql: `INSERT INTO paper_symbol_meta
      (symbol_code, valid_from, valid_to, name, exchange, board, industry_code, industry_name,
       is_st, lot_size, limit_pct_bp, no_price_limit, listed_at, delisted_at, source_id, meta_hash)
      VALUES (?, ?, NULL, ?, 'SH', 'main_sh', '801780', '银行', ?, 100, 1000, 0, '2020-01-02', NULL, 'test', ?)`,
    args: [code, validFrom, name, isSt ? 1 : 0, `hash-${code}-${validFrom}`],
  })
}

async function insertNews(sourceId: string, publishedAt: string, title: string): Promise<number> {
  const r = await db.execute({
    sql: `INSERT INTO news_archive (source, source_id, title, content, published_at, fetched_at)
          VALUES ('test', ?, ?, '正文', ?, ?)`,
    args: [sourceId, title, publishedAt, publishedAt],
  })
  const newsId = Number(r.lastInsertRowid)
  await db.execute({
    sql: `INSERT INTO analysis_result
      (news_id, signal_score, category, impact_level, sentiment, summary, analyzed_at)
      VALUES (?, 4, '行业', 'significant', 'positive', ?, ?)`,
    args: [newsId, `${title} 摘要`, publishedAt],
  })
  return newsId
}

async function insertDecision(runId: string, decisionId: string, seq: number, decidedFor: string) {
  await db.execute({
    sql: `INSERT INTO paper_agent_runs
      (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status, model,
       prompt_version, input_json, raw_response, market_view, review, decisions_json, usage_json,
       error_code, error_message, created_at, completed_at)
      VALUES (?, ?, ?, ?, ?, 'scheduled', 'planned', 'deepseek-chat', 'paper-agent-v1',
        '{}', '{}', '震荡', '', '[]', '{}', NULL, NULL, ?, ?)`,
    args: [runId, experimentId, userId, decidedFor, decidedFor, NOW, NOW],
  })
  await db.execute({
    sql: `INSERT INTO paper_agent_decisions
      (id, run_id, experiment_id, account_id, seq, symbol_code, symbol_name, action, conviction,
       thesis, evidence_json, counter_evidence_json, invalidation, planned_qty, planned_price_cents,
       stop_price_cents, position_qty_before, card_id, order_id, status, status_reason,
       decided_for_date, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '测试股', 'buy', 70, '测试逻辑', '[]', '[]', '跌破止损',
        NULL, NULL, NULL, 0, NULL, NULL, 'noted', NULL, ?, ?, ?)`,
    args: [decisionId, runId, experimentId, userId, seq, SYMBOL_B, decidedFor, NOW, NOW],
  })
}

async function snapshotOutcomes(symbol: string) {
  const r = await db.execute({
    sql: `SELECT decision_id, horizon_days, evaluate_date, entry_price_cents, end_price_cents,
                 return_bp, benchmark_return_bp, alpha_bp, max_favorable_bp, max_adverse_bp,
                 direction_hit, alpha_hit, invalid_bp, data_quality, notes
          FROM (SELECT *, NULL AS invalid_bp FROM paper_agent_outcomes)
          WHERE decision_id IN (SELECT id FROM paper_agent_decisions WHERE symbol_code = ?)
          ORDER BY decision_id, horizon_days`,
    args: [symbol],
  })
  return JSON.parse(JSON.stringify(r.rows))
}

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = path.join(dir, 'pit.db')
  vi.resetModules()
  const dbMod = await import('../lib/db')
  db = await dbMod.getDb()
  repo = await import('../lib/paper/repo')
  features = await import('../lib/paper/features')
  agent = await import('../lib/paper/agent')

  const created = await repo.createPaperExperiment({
    name: '前视审计测试',
    protocolVersion: 'v1',
    benchmarkCode: BENCH,
    initialCashCents: INITIAL,
    policy: DEFAULT_PAPER_POLICY,
    startedAt: NOW,
    now: NOW,
  })
  experimentId = created.experiment.id
  userId = created.accounts.find((a: any) => a.kind === 'user').id

  await insertMetaRow(SYMBOL_A, '2020-01-01', '测试标的A')
  await insertMetaRow(SYMBOL_B, '2020-01-01', '测试标的B')

  for (const tradeDate of [D1, D2, D3]) {
    await db.execute({
      sql: `INSERT OR IGNORE INTO trading_calendar (trade_date, is_open, source_id, updated_at)
            VALUES (?, 1, 'test', ?)`,
      args: [tradeDate, NOW],
    })
  }

  // 历史窗口（截止 D1）：A 与 B 都有 30 根日线，benchmark 有 30 根日线，市场概览有 D1 宽度。
  for (const date of barDays(D1, 30)) {
    await insertBar(SYMBOL_A, date, 10, 10)
    await insertBar(SYMBOL_B, date, 10, 10)
    await insertBar(BENCH, date, 3000, 3000)
  }
  await db.execute({
    sql: `INSERT INTO market_overview (trade_date, breadth_json, turnover_json, source_id, is_demo, created_at)
          VALUES (?, '{"up":3000,"flat":200,"down":1800}', '{}', 'test', 0, ?)`,
    args: [D1, NOW],
  })
  // 覆盖 benchmark 的 D1/D2 为可控价格，供事后评估核对。
  await db.execute({
    sql: `UPDATE market_bars SET open = 3000, high = 3010, low = 2995, close = 3010
          WHERE code = ? AND trade_date = ?`,
    args: [BENCH, D1],
  })
  await insertBar(BENCH, D2, 3015, 3030)
  await db.execute({
    sql: `UPDATE market_bars SET open = 10.0, high = 10.1, low = 9.95, close = 10.1
          WHERE code = ? AND trade_date = ?`,
    args: [SYMBOL_B, D1],
  })
  await insertBar(SYMBOL_B, D2, 10.2, 10.5)
})

afterAll(async () => {
  await db?.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
})

function byDecision(rows: any[], decisionId: string, horizon: number) {
  return rows.find((row) => row.decision_id === decisionId && row.horizon_days === horizon)
}

describe('前视审计：事后评估', () => {
  it('注入未来 K 线不改变已评估的历史结果；未来 K 线进入窗口时才生效', async () => {
    await insertDecision('arun-pit-d1', 'dec-pit-d1', 1, D1)
    await insertDecision('arun-pit-d2', 'dec-pit-d2', 1, D2)

    const first = await agent.runPaperAgentOutcomes({
      experimentId,
      tradeDate: D2,
      now: EVAL_NOW,
      allowNetwork: false,
    })
    expect(first.skipped).toBe(false)

    const baseline = await snapshotOutcomes(SYMBOL_B)
    const d1t1 = byDecision(baseline, 'dec-pit-d1', 1)
    expect(d1t1).toMatchObject({
      evaluate_date: D2,
      entry_price_cents: 1000,
      end_price_cents: 1050,
      return_bp: 500,
      benchmark_return_bp: 100,
      alpha_bp: 400,
      direction_hit: 1,
      data_quality: 'pass',
    })
    expect(byDecision(baseline, 'dec-pit-d2', 1)).toBeUndefined()

    // 注入未来（D3）极端 K 线后，以同一评估日重跑：历史评估结果必须逐字段不变。
    await insertBar(SYMBOL_B, D3, 50, 99, 100, 40)
    await insertBar(BENCH, D3, 4000, 5000)
    const rerun = await agent.runPaperAgentOutcomes({
      experimentId,
      tradeDate: D2,
      now: EVAL_NOW,
      allowNetwork: false,
    })
    expect(rerun.skipped).toBe(false)
    expect(await snapshotOutcomes(SYMBOL_B)).toEqual(baseline)

    // 正对照：评估日推进到 D3，D3 的 K 线才进入 T+1 窗口。
    const later = await agent.runPaperAgentOutcomes({
      experimentId,
      tradeDate: D3,
      now: EVAL_NOW,
      allowNetwork: false,
    })
    expect(later.skipped).toBe(false)
    const laterRows = await snapshotOutcomes(SYMBOL_B)
    const d2t1 = byDecision(laterRows, 'dec-pit-d2', 1)
    expect(d2t1).toMatchObject({ evaluate_date: D3, entry_price_cents: 1020, end_price_cents: 9900 })
    // 更早的决策样本依旧保持 D2 的收盘结果，不被 D3 改写。
    expect(byDecision(laterRows, 'dec-pit-d1', 1)).toMatchObject({
      evaluate_date: D2,
      end_price_cents: 1050,
    })
  })
})

describe('前视审计：日线 / 涨跌停 / 停牌 / 元数据', () => {
  it('注入未来行情与状态后，历史特征包与结算输入逐字段不变', async () => {
    const bundleInput = {
      tradeDate: D1,
      benchmarkCode: BENCH,
      symbols: [SYMBOL_A],
      positions: [],
      policy: DEFAULT_PAPER_POLICY,
    }
    const bundleBefore = await features.loadPaperFeatureBundle(bundleInput)
    const inputsBefore = await repo.loadPaperMarketInputs(SYMBOL_A, D1)
    expect(bundleBefore.features).toHaveLength(1)

    // 未来：D2/D3 暴涨日线、停牌+ST、涨跌停大幅移动、新 SCD2 元数据改名并带 ST。
    await insertBar(SYMBOL_A, D2, 20, 20, 21, 19)
    await insertBar(SYMBOL_A, D3, 30, 30, 31, 29)
    await db.execute({
      sql: `INSERT INTO paper_market_status_daily
        (symbol_code, trade_date, is_suspended, is_st, status_source, fetched_at)
        VALUES (?, ?, 1, 1, 'test', ?)`,
      args: [SYMBOL_A, D2, NOW],
    })
    await db.execute({
      sql: `INSERT INTO paper_limit_price_daily
        (symbol_code, trade_date, limit_up_cents, limit_down_cents, source_id, fetched_at)
        VALUES (?, ?, 2000, 100, 'test', ?)`,
      args: [SYMBOL_A, D2, NOW],
    })
    await insertMetaRow(SYMBOL_A, D2, '未来改名', true)

    const bundleAfter = await features.loadPaperFeatureBundle(bundleInput)
    const inputsAfter = await repo.loadPaperMarketInputs(SYMBOL_A, D1)
    expect(bundleAfter).toEqual(bundleBefore)
    expect(inputsAfter).toEqual(inputsBefore)
    expect(bundleAfter.features[0].lastCloseCents).toBe(1000)
    expect(inputsAfter.market.bar?.openCents).toBe(1000)

    // 正对照：把 as_of 推进到 D2，未来数据才进入特征包与结算输入。
    const bundleD2 = await features.loadPaperFeatureBundle({ ...bundleInput, tradeDate: D2 })
    expect(bundleD2.features[0].lastCloseCents).toBe(2000)
    expect(bundleD2.features[0].meta?.name).toBe('未来改名')
    expect(bundleD2.features[0].meta?.isSt).toBe(true)
    expect(bundleD2.features[0].status?.isSuspended).toBe(true)
    const inputsD2 = await repo.loadPaperMarketInputs(SYMBOL_A, D2)
    expect(inputsD2.market.bar?.openCents).toBe(2000)
    expect(inputsD2.market.limit?.limitUpCents).toBe(2000)
    expect(inputsD2.market.status?.isSuspended).toBe(true)
  })
})

describe('前视审计：公告与新闻', () => {
  it('未来发布的新闻不进入 as_of 时点的 agent 上下文，晚于 as_of 才可见', async () => {
    const asOf = '2026-06-01T08:00:00.000Z'
    const pastId = await insertNews('pit-past', '2026-05-31T20:00:00.000Z', '昨日已发布利好')
    const futureId = await insertNews('pit-future', '2026-06-01T10:00:00.000Z', '未来才发布的公告')

    const experiment = await repo.getPaperExperiment(experimentId)
    const account = (await repo.listPaperAccounts(experimentId)).find((a: any) => a.kind === 'user')!
    const { policy } = await repo.getPaperExperimentPolicy(experimentId)
    const input = {
      experiment,
      account,
      policy,
      barsDate: D1,
      planTradeDate: D2,
      now: asOf,
    }

    const first = await agent.buildAgentContext(input)
    expect(first.context.news.map((n: any) => n.id)).toEqual([pastId])

    // 未来新闻落库后，同一 as_of 构建出的上下文必须完全一致。
    const second = await agent.buildAgentContext(input)
    expect(second.context).toEqual(first.context)
    expect(second.context.news.map((n: any) => n.id)).not.toContain(futureId)

    // 正对照：as_of 晚于发布时间后，两条新闻都可见。
    const later = await agent.buildAgentContext({ ...input, now: '2026-06-01T12:00:00.000Z' })
    expect(later.context.news.map((n: any) => n.id)).toEqual([futureId, pastId])
  })
})
