import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { DEFAULT_PAPER_POLICY } from '../lib/paper/policy'
import { fundUniverseCodes } from '../lib/cockpit/fund-codes'

/**
 * 盘中自动交易全链路：守卫顺序、LLM 重试与失败留痕、中断续跑（不再问模型）、
 * 同日快照新鲜度、基金按份成交与基金口径费率、止损/涨停/T+1/停牌拦截。
 */

const llm = vi.hoisted(() => ({
  config: { apiKey: 'test-key', baseUrl: 'https://llm.test/v1', model: 'deepseek-chat' },
  replies: [] as Array<{ content: string; finishReason?: string }>,
  chatCompletion: vi.fn(),
  getEffectiveLlmConfig: vi.fn(),
}))
vi.mock('../lib/llm/client', () => ({ chatCompletion: llm.chatCompletion }))
vi.mock('../lib/llm/config', () => ({
  getEffectiveLlmConfig: llm.getEffectiveLlmConfig,
  PRICING: { inputPerMillion: 1, outputPerMillion: 2, currency: '¥' },
}))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-intraday-test-'))
delete process.env.TURSO_DATABASE_URL
delete process.env.TURSO_AUTH_TOKEN
process.env.NEWS_DB_PATH = path.join(dir, 'intraday.db')
vi.resetModules()

const D1 = '2026-06-01'
const D2 = '2026-06-02'
const D3 = '2026-06-03'
const D4 = '2026-06-04'
const SAT = '2026-06-06'
const SYMBOL = '600000.SH'
const FUND = '510300.SH'
const HELD = '600004.SH'
const BENCH = '000001.SH'
const INITIAL = 50_000_000
const now0 = `${D1}T00:00:00.000Z`

let dbModule: typeof import('../lib/db')
let repo: typeof import('../lib/paper/repo')
let intraday: typeof import('../lib/paper/intraday')
let agentMod: typeof import('../lib/paper/agent')
let experimentMod: typeof import('../lib/paper/experiment')
let expId = ''
let userId = ''

type Arg = string | number | null
async function all(sql: string, args: Arg[] = []) {
  const db = await dbModule.getDb()
  const r = await db.execute({ sql, args })
  return r.rows
}
async function one(sql: string, args: Arg[] = []) {
  return (await all(sql, args))[0]
}
async function exec(sql: string, args: Arg[] = []) {
  const db = await dbModule.getDb()
  return db.execute({ sql, args })
}
async function eventsFor(runId: string) {
  const rows = await all('SELECT kind, message FROM paper_agent_events WHERE run_id = ? ORDER BY id', [runId])
  return rows.map((r) => [String(r.kind), String(r.message)])
}

function weekdayList(endDate: string, count: number): string[] {
  const out: string[] = []
  const cursor = new Date(`${endDate}T00:00:00Z`)
  while (out.length < count) {
    const dow = cursor.getUTCDay()
    if (dow !== 0 && dow !== 6) out.unshift(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  return out
}

type BarSpec = { open: number; high: number; low: number; close: number; volume: number; amount: number }
function barSpec(code: string, i: number): BarSpec {
  if (code === SYMBOL) {
    const close = Number((100 + i * 0.05).toFixed(2))
    return {
      open: Number((close - 0.1).toFixed(2)),
      high: Number((close + 2).toFixed(2)),
      low: Number((close - 2).toFixed(2)),
      close,
      volume: 1_000_000,
      amount: 500_000_000,
    }
  }
  if (code === FUND) {
    const close = Number((4.0 + i * 0.001).toFixed(4))
    return {
      open: Number((close - 0.01).toFixed(4)),
      high: Number((close + 0.02).toFixed(4)),
      low: Number((close - 0.02).toFixed(4)),
      close,
      volume: 1_000_000,
      amount: 500_000_000,
    }
  }
  if (code === HELD) {
    return { open: 10, high: 10.2, low: 9.8, close: 10, volume: 1_000_000, amount: 500_000_000 }
  }
  const close = 3500 + i
  return { open: close - 5, high: close + 10, low: close - 10, close, volume: 1_000_000, amount: 5_000_000_000 }
}
async function insertBar(code: string, tradeDate: string, spec: BarSpec) {
  await exec(
    `INSERT INTO market_bars (code, trade_date, open, high, low, close, volume, amount, adj_factor, adjust_type, source_id, fetched_at, is_demo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'raw', 'test', ?, 0)`,
    [code, tradeDate, spec.open, spec.high, spec.low, spec.close, spec.volume, spec.amount, now0],
  )
}
async function seedQuote(
  code: string,
  name: string,
  price: number,
  tradeTime: string,
  delaySeconds = 15,
  source = 'eastmoney-live',
  previousClose = price,
  changePct = 0,
) {
  await exec(
    `INSERT INTO realtime_quotes (code, name, price, previous_close, change_pct, trade_time, delay_seconds, source_id, fetched_at, is_demo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [code, name, price, previousClose, changePct, tradeTime, delaySeconds, source, tradeTime],
  )
}
function runIdFor(barsDate: string, slot: string) {
  return `arun-${expId}-${barsDate}-intraday-${slot.replace(':', '')}`
}
function planReply(decisions: unknown[], marketView = '盘中偏强', review = '测试复盘') {
  return { content: JSON.stringify({ marketView, review, decisions }) }
}
async function seedRunAndDecision(input: {
  runId: string
  slot: string
  symbol: string
  symbolName: string
  action: string
  plannedQty: number
  plannedPriceCents: number
  stopPriceCents: number | null
  positionQtyBefore: number
  tradeDate?: string
  barsDate?: string
}) {
  const tradeDate = input.tradeDate ?? D2
  const barsDate = input.barsDate ?? D1
  await exec(
    `INSERT INTO paper_agent_runs (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status, model, prompt_version, input_json, decisions_json, run_kind, slot, created_at)
     VALUES (?, ?, ?, ?, ?, 'scheduled', 'planned', 'deepseek-chat', 'paper-agent-intraday-v1', '{}', '[]', 'intraday', ?, ?)`,
    [input.runId, expId, userId, barsDate, tradeDate, input.slot, now0],
  )
  await exec(
    `INSERT INTO paper_agent_decisions (id, run_id, experiment_id, account_id, seq, symbol_code, symbol_name, action, conviction, thesis, evidence_json, counter_evidence_json, invalidation, planned_qty, planned_price_cents, stop_price_cents, position_qty_before, card_id, order_id, status, status_reason, decided_for_date, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, 70, '测试', '[]', '[]', '测试', ?, ?, ?, ?, NULL, NULL, 'planned', NULL, ?, ?, ?)`,
    [
      `adec-${input.runId}-1`, input.runId, expId, userId, input.symbol, input.symbolName, input.action,
      input.plannedQty, input.plannedPriceCents, input.stopPriceCents, input.positionQtyBefore,
      tradeDate, now0, now0,
    ],
  )
}

describe('投资顾问盘中自动交易', () => {
  beforeAll(async () => {
    // 盘中计划的交易时间戳跟随真实耗时；钉住 Date 让 finished_at 可断言
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(now0))
    llm.getEffectiveLlmConfig.mockImplementation(async () => ({ ...llm.config }))
    llm.chatCompletion.mockImplementation(async () => {
      const next = llm.replies.shift()
      if (!next) throw new Error('测试未提供模型回复')
      return {
        content: next.content,
        finishReason: next.finishReason ?? 'stop',
        usage: { prompt_tokens: 100, completion_tokens: 50 },
        model: 'deepseek-chat',
      }
    })
    dbModule = await import('../lib/db')
    repo = await import('../lib/paper/repo')
    intraday = await import('../lib/paper/intraday')
    agentMod = await import('../lib/paper/agent')
    experimentMod = await import('../lib/paper/experiment')

    const created = await repo.createPaperExperiment({
      name: '盘中自动交易测试',
      protocolVersion: 'v1',
      benchmarkCode: BENCH,
      initialCashCents: INITIAL,
      policy: DEFAULT_PAPER_POLICY,
      startedAt: now0,
      now: now0,
    })
    expId = created.experiment.id
    userId = created.accounts.find((a) => a.kind === 'user')!.id

    const days = [...weekdayList(D1, 90), D2, D3]
    const barsDays = days.slice(0, -1)
    await exec('BEGIN')
    for (const d of days) {
      await exec('INSERT INTO trading_calendar (trade_date, is_open, source_id, updated_at) VALUES (?, 1, ?, ?)', [d, 'test', now0])
    }
    await exec('COMMIT')
    for (let i = 0; i < barsDays.length; i += 1) {
      for (const code of [SYMBOL, FUND, HELD, BENCH]) {
        await insertBar(code, barsDays[i], barSpec(code, i))
      }
    }
    for (const d of [D1, D2]) {
      await exec(
        `INSERT INTO market_overview (trade_date, breadth_json, turnover_json, source_id, is_demo, created_at)
         VALUES (?, ?, ?, 'test', 0, ?)`,
        [d, JSON.stringify({ up: 3000, flat: 200, down: 1800 }), '{}', now0],
      )
    }
    await exec("INSERT INTO symbols (code, name, exchange, industry_l1, source_id, updated_at) VALUES (?, ?, 'SH', ?, 'test', ?)", [SYMBOL, '浦发银行', '银行', now0])
    await exec("INSERT INTO symbols (code, name, exchange, industry_l1, source_id, updated_at) VALUES (?, ?, 'SH', ?, 'test', ?)", [HELD, '白云机场', '交通运输', now0])
    await exec(
      `INSERT INTO fund_basics (code, name, fund_type, invest_type, market, benchmark, list_date, delist_date, source_id, updated_at)
       VALUES (?, '沪深300ETF', '股票型', '宽基指数', 'E', '沪深300指数', '2012-05-28', NULL, 'test', ?)`,
      [FUND, now0],
    )
    for (const code of [SYMBOL, FUND, HELD]) {
      await exec(
        "INSERT INTO paper_universe (experiment_id, symbol_code, source, reason, added_at, removed_at) VALUES (?, ?, 'system', '测试池', ?, NULL)",
        [expId, code, now0],
      )
    }
    await repo.recordPaperNav({
      accountId: userId,
      tradeDate: D1,
      cashCents: INITIAL,
      marketValueCents: 0,
      totalEquityCents: INITIAL,
      now: now0,
    })
  }, 60_000)

  it('freshQuote：只接受同一交易日内且 5 分钟内的快照', () => {
    expect(intraday.MAX_QUOTE_AGE_MS).toBe(300_000)
    expect(intraday.INTRADAY_PROMPT_VERSION).toBe('paper-agent-intraday-v1')
    const nowMs = Date.parse(`${D2}T02:01:00.000Z`)
    const quote = (priceCents: number, tradeTime: string) => ({
      symbolCode: SYMBOL,
      priceCents,
      previousCloseCents: null,
      changePct: null,
      tradeTime,
      delaySeconds: 15,
      sourceId: 's',
      fetchedAt: tradeTime,
    })
    const at = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString()
    expect(intraday.freshQuote(quote(10450, at(-300_000)), D2, nowMs)).not.toBeNull()
    expect(intraday.freshQuote(quote(10450, at(-300_001)), D2, nowMs)).toBeNull()
    expect(intraday.freshQuote(quote(10450, at(60_000)), D2, nowMs)).not.toBeNull()
    expect(intraday.freshQuote(quote(10450, at(60_001)), D2, nowMs)).toBeNull()
    expect(intraday.freshQuote(quote(10450, `${D1}T07:00:00.000Z`), D2, nowMs)).toBeNull()
    expect(intraday.freshQuote(quote(0, at(-1000)), D2, nowMs)).toBeNull()
    expect(intraday.freshQuote(quote(10450, 'not-a-date'), D2, nowMs)).toBeNull()
    expect(intraday.freshQuote(undefined, D2, nowMs)).toBeNull()
  })

  it('守卫：非法槽位 / 旧交易日 / 休市日 / 无实验 / 窗口关闭 / 无新鲜快照', async () => {
    expect(await intraday.runPaperIntraday({ slot: '09:30', now: `${D2}T02:01:00.000Z` }))
      .toEqual({ skipped: true, reason: 'INVALID_SLOT', tradeDate: D2, slot: '09:30', detail: {} })
    expect(await intraday.runPaperIntraday({ slot: '10:00', tradeDate: D1, now: `${D2}T02:01:00.000Z` }))
      .toEqual({ skipped: true, reason: 'STALE_TRADE_DATE', tradeDate: D1, slot: '10:00', detail: {} })
    expect(await intraday.runPaperIntraday({ slot: '10:00', now: `${SAT}T02:01:00.000Z` }))
      .toEqual({ skipped: true, reason: 'NOT_TRADING_DAY', tradeDate: SAT, slot: '10:00', detail: {} })
    expect(await intraday.runPaperIntraday({ experimentId: 'exp-missing', slot: '10:00', now: `${D2}T02:01:00.000Z` }))
      .toEqual({ skipped: true, reason: 'NO_ACTIVE_EXPERIMENT', tradeDate: D2, slot: '10:00', detail: {} })
    expect(await intraday.runPaperIntraday({ slot: '11:00', now: `${D2}T02:05:00.000Z` }))
      .toEqual({ skipped: true, reason: 'SLOT_CLOSED', tradeDate: D2, slot: '11:00', runId: runIdFor(D1, '11:00'), detail: {} })

    const stale = await intraday.runPaperIntraday({ slot: '10:00', now: `${D2}T02:01:00.000Z` })
    expect(stale).toMatchObject({ skipped: true, reason: 'STALE_QUOTE', tradeDate: D2, slot: '10:00' })
    expect(stale.runId).toBeUndefined()
    const warnings = (stale.detail as { warnings: string[] }).warnings
    expect(warnings).toHaveLength(fundUniverseCodes().length - 1)
    for (const w of warnings) expect(w.endsWith('缺少日线，跳过')).toBe(true)
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_agent_runs WHERE id = ?', [runIdFor(D1, '10:00')]))?.n)).toBe(0)
    expect(llm.chatCompletion).not.toHaveBeenCalled()
  }, 20_000)

  it('D2 10:00：买入决策落库、下单、成交并按快照价入账', async () => {
    await seedQuote(SYMBOL, '浦发银行', 104.5, `${D2}T02:00:00.000Z`)
    const content = planReply([{
      symbol: SYMBOL, action: 'buy', conviction: 70, thesis: '测试买入',
      evidence: ['证据一', '证据二'], counterEvidence: ['反证一'], invalidation: '跌破止损',
      plannedPriceCents: 10450, stopPriceCents: 10200,
    }]).content
    llm.replies.push({ content })
    const runId = runIdFor(D1, '10:00')
    const result = await intraday.runPaperIntraday({ slot: '10:00', now: `${D2}T02:01:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D2, slot: '10:00', runId,
      decisions: 1, orders: 1, warnings: [],
      detail: { marketView: '盘中偏强', planned: 1, noted: 0, skippedDecisions: 0, executed: 1, blocked: 0, errors: 0, freshQuotes: 1 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(1)

    const runRow = await one('SELECT * FROM paper_agent_runs WHERE id = ?', [runId])
    expect(runRow).toMatchObject({
      experiment_id: expId, account_id: userId, bars_date: D1, plan_trade_date: D2,
      trigger_source: 'scheduled', status: 'executed', model: 'deepseek-chat',
      prompt_version: 'paper-agent-intraday-v1', run_kind: 'intraday', slot: '10:00',
      market_view: '盘中偏强', review: '测试复盘', error_code: null, error_message: null,
      created_at: `${D2}T02:01:00.000Z`, completed_at: `${D2}T02:01:00.000Z`,
    })
    expect(JSON.parse(String(runRow?.decisions_json))).toEqual([
      { symbol: SYMBOL, action: 'buy', conviction: 70, status: 'planned', reason: null, qty: 200, price: 10450 },
    ])
    expect(JSON.parse(String(runRow?.usage_json))).toEqual({ prompt_tokens: 100, completion_tokens: 50 })

    const dec = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])
    expect(dec).toMatchObject({
      run_id: runId, experiment_id: expId, account_id: userId, seq: 1,
      symbol_code: SYMBOL, symbol_name: '浦发银行', action: 'buy', conviction: 70,
      status: 'executed', status_reason: null, planned_qty: 200, planned_price_cents: 10450,
      stop_price_cents: 10200, position_qty_before: 0, decided_for_date: D2, card_id: null,
    })
    expect(String(dec?.order_id ?? '')).not.toBe('')

    const order = await one('SELECT * FROM paper_orders WHERE client_request_id = ?', [`agent:adec-${runId}-1`])
    expect(order).toMatchObject({
      experiment_id: expId, account_id: userId, card_id: null, card_version: null, actor: 'user',
      symbol_code: SYMBOL, side: 'buy', order_type: 'intraday_market', qty: 200, status: 'filled',
      condition_op: null, trigger_price_cents: null, target_trade_date: D2, is_demo: 0,
      idempotency_key: `agent:adec-${runId}-1`,
      confirmed_at: `${D2}T02:01:00.000Z`, cutoff_at: `${D2}T02:01:00.000Z`,
      settled_at: `${D2}T02:01:00.000Z`, created_at: `${D2}T02:01:00.000Z`, updated_at: `${D2}T02:01:00.000Z`,
    })
    expect(order?.id).toBe(dec?.order_id)
    expect(String(order?.request_hash ?? '').length).toBeGreaterThan(0)

    const fill = await one('SELECT * FROM paper_fills WHERE order_id = ?', [String(order?.id)])
    expect(fill).toMatchObject({
      id: `fill-${String(order?.id)}`, experiment_id: expId, account_id: userId, symbol_code: SYMBOL,
      side: 'buy', qty: 200, price_cents: 10456, gross_cents: 2091200, commission_cents: 523,
      stamp_tax_cents: 0, transfer_fee_cents: 21, slippage_cents: 1200, total_fees_cents: 544,
      trade_date: D2, trade_time: '10:01', settled_at: `${D2}T02:01:00.000Z`,
      price_basis: 'intraday_quote', price_source_id: 'eastmoney-live', bar_fetched_at: null,
      bar_hash: null, snapshot_id: `asnap-${runId}`, quote_trade_time: `${D2}T02:00:00.000Z`,
      quote_source_id: 'eastmoney-live', quote_delay_seconds: 15, is_demo: 0, created_at: `${D2}T02:01:00.000Z`,
    })

    const cash = await all('SELECT * FROM paper_cash_entries WHERE fill_id = ? ORDER BY id', [String(fill?.id)])
    expect(cash.map((r) => [String(r.kind), Number(r.amount_cents), Number(r.balance_after_cents), String(r.memo)]))
      .toEqual([
        ['buy', -2091200, 47908800, `买入 ${SYMBOL}`],
        ['fee', -544, 47908256, '佣金+过户费'],
      ])
    expect(cash[0]).toMatchObject({ ref_type: 'fill', ref_id: fill?.id, order_id: order?.id, trade_date: D2, created_at: `${D2}T02:01:00.000Z` })

    const lot = await one('SELECT * FROM paper_tax_lots WHERE open_fill_id = ?', [String(fill?.id)])
    expect(lot).toMatchObject({
      id: `lot-${String(fill?.id)}`, account_id: userId, symbol_code: SYMBOL, open_date: D2,
      qty: 200, cost_total_cents: 2091200, created_at: `${D2}T02:01:00.000Z`,
    })
    expect(await one('SELECT total_qty, available_qty, frozen_qty, avg_cost_cents FROM paper_positions WHERE account_id = ? AND symbol_code = ?', [userId, SYMBOL]))
      .toMatchObject({ total_qty: 200, available_qty: 0, frozen_qty: 200, avg_cost_cents: 10456 })
    expect(Number((await one('SELECT cash_cents FROM paper_accounts WHERE id = ?', [userId]))?.cash_cents)).toBe(47908256)
    expect(Number((await one("SELECT COUNT(*) AS n FROM paper_audit_log WHERE action = 'order.intraday_filled'"))?.n)).toBe(1)

    expect(await one('SELECT * FROM paper_snapshots WHERE id = ?', [`asnap-${runId}`]))
      .toMatchObject({ experiment_id: expId, trade_date: D2, as_of: `${D2}T02:01:00.000Z`, dataset_version: `agent:${D1}`, is_demo: 0 })

    const orderEvents = await all('SELECT event_type, from_status, to_status, payload_json FROM paper_order_events WHERE order_id = ? ORDER BY seq', [String(order?.id)])
    expect(orderEvents.map((r) => [String(r.event_type), r.from_status, r.to_status])).toEqual([
      ['confirmed', null, 'confirmed'],
      ['filled', 'confirmed', 'filled'],
    ])
    expect(JSON.parse(String(orderEvents[0]?.payload_json))).toMatchObject({
      side: 'buy', qty: 200, orderType: 'intraday_market', priceCents: 10456,
      quoteTradeTime: `${D2}T02:00:00.000Z`, quoteSourceId: 'eastmoney-live', quoteDelaySeconds: 15, slot: '10:00',
    })
    expect(JSON.parse(String(orderEvents[1]?.payload_json))).toMatchObject({
      priceCents: 10456, qty: 200, grossCents: 2091200, totalFeesCents: 544, quoteTradeTime: `${D2}T02:00:00.000Z`,
    })

    expect(await eventsFor(runId)).toEqual([
      ['planning', '开始生成盘中决策'],
      ['decision', `${SYMBOL} 买入（置信 70）`],
      ['planned', '盘中计划完成：1 条决策，1 条待执行'],
      ['filled', '买入成交 200 股 @104.56'],
    ])
    const attempts = await all('SELECT attempt_no, raw_response, error_message FROM paper_agent_attempts WHERE run_id = ? ORDER BY attempt_no', [runId])
    expect(attempts.map((r) => [Number(r.attempt_no), String(r.raw_response), r.error_message])).toEqual([[1, content, null]])

    const again = await intraday.runPaperIntraday({ slot: '10:00', now: `${D2}T02:01:00.000Z` })
    expect(again).toEqual({ skipped: true, reason: 'ALREADY_EXECUTED', tradeDate: D2, slot: '10:00', runId, detail: {} })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(1)
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(1)
  }, 20_000)

  it('D2 11:00：中断的 planned 运行直接续跑清仓，不重新问模型', async () => {
    await exec(
      `INSERT INTO paper_orders (id, experiment_id, account_id, card_id, card_version, actor, symbol_code, side, order_type, qty, condition_op, trigger_price_cents, status, client_request_id, idempotency_key, request_hash, target_trade_date, off_plan_reason, reject_code, reject_detail, is_demo, confirmed_at, cutoff_at, settled_at, created_at, updated_at)
       VALUES ('ord-seed-held', ?, ?, NULL, NULL, 'user', ?, 'buy', 'intraday_market', 500, NULL, NULL, 'filled', 'seed:held', 'seed:held', 'seed-hash', ?, NULL, NULL, NULL, 0, ?, ?, ?, ?, ?)`,
      [expId, userId, HELD, D1, now0, now0, now0, now0, now0],
    )
    await exec(
      `INSERT INTO paper_fills (id, order_id, experiment_id, account_id, symbol_code, side, qty, price_cents, gross_cents, commission_cents, stamp_tax_cents, transfer_fee_cents, slippage_cents, total_fees_cents, trade_date, trade_time, settled_at, price_basis, price_source_id, bar_fetched_at, bar_hash, snapshot_id, quote_trade_time, quote_source_id, quote_delay_seconds, is_demo, created_at)
       VALUES ('fill-seed-held', 'ord-seed-held', ?, ?, ?, 'buy', 500, 1000, 500000, 500, 0, 5, 0, 505, ?, '10:00', ?, 'intraday_quote', 'seed', NULL, NULL, NULL, NULL, NULL, NULL, 0, ?)`,
      [expId, userId, HELD, D1, now0, now0],
    )
    await exec(
      `INSERT INTO paper_tax_lots (id, account_id, symbol_code, open_fill_id, open_date, qty, cost_total_cents, created_at)
       VALUES ('lot-fill-seed-held', ?, ?, 'fill-seed-held', ?, 500, 500000, ?)`,
      [userId, HELD, D1, now0],
    )
    await exec(
      `INSERT INTO paper_cash_entries (id, account_id, kind, amount_cents, balance_after_cents, ref_type, ref_id, order_id, fill_id, trade_date, memo, created_at)
       VALUES ('fill-seed-held:buy', ?, 'buy', -500000, 47408256, 'fill', 'fill-seed-held', 'ord-seed-held', 'fill-seed-held', ?, ?, ?)`,
      [userId, D1, `买入 ${HELD}`, now0],
    )
    await exec(
      `INSERT INTO paper_cash_entries (id, account_id, kind, amount_cents, balance_after_cents, ref_type, ref_id, order_id, fill_id, trade_date, memo, created_at)
       VALUES ('fill-seed-held:fee', ?, 'fee', -505, 47407751, 'fill', 'fill-seed-held', 'ord-seed-held', 'fill-seed-held', ?, '佣金+过户费', ?)`,
      [userId, D1, now0],
    )
    const conn = await dbModule.getDb()
    await repo.refreshPaperAccountCash(conn, userId)
    await repo.refreshPaperPositions(conn, userId, D1)

    const runId = runIdFor(D1, '11:00')
    await seedRunAndDecision({
      runId, slot: '11:00', symbol: HELD, symbolName: '白云机场', action: 'exit',
      plannedQty: 500, plannedPriceCents: 1000, stopPriceCents: null, positionQtyBefore: 500,
    })
    await seedQuote(HELD, '白云机场', 10.0, `${D2}T03:00:00.000Z`)

    const result = await intraday.runPaperIntraday({ slot: '11:00', now: `${D2}T03:01:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D2, slot: '11:00', runId,
      decisions: 0, orders: 1, warnings: [],
      detail: { resumed: true, executed: 1, blocked: 0, skippedDecisions: 0, errors: 0 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(1)

    const dec = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])
    expect(dec).toMatchObject({ status: 'executed', status_reason: null })
    expect(String(dec?.order_id ?? '')).not.toBe('')
    const order = await one('SELECT * FROM paper_orders WHERE client_request_id = ?', [`agent:adec-${runId}-1`])
    expect(order).toMatchObject({
      side: 'sell', order_type: 'intraday_market', qty: 500, status: 'filled',
      target_trade_date: D2, client_request_id: `agent:adec-${runId}-1`,
    })
    const fill = await one('SELECT * FROM paper_fills WHERE order_id = ?', [String(order?.id)])
    expect(fill).toMatchObject({
      id: `fill-${String(order?.id)}`, account_id: userId, symbol_code: HELD, side: 'sell', qty: 500,
      price_cents: 999, gross_cents: 499500, commission_cents: 500, stamp_tax_cents: 250,
      transfer_fee_cents: 5, slippage_cents: 500, total_fees_cents: 755, trade_date: D2,
      trade_time: '11:01', settled_at: `${D2}T03:01:00.000Z`, price_basis: 'intraday_quote',
      price_source_id: 'eastmoney-live', snapshot_id: `asnap-${runId}`,
      quote_trade_time: `${D2}T03:00:00.000Z`, quote_source_id: 'eastmoney-live', quote_delay_seconds: 15,
    })
    const cash = await all('SELECT kind, amount_cents, balance_after_cents, memo FROM paper_cash_entries WHERE fill_id = ? ORDER BY id', [String(fill?.id)])
    expect(cash.map((r) => [String(r.kind), Number(r.amount_cents), Number(r.balance_after_cents), String(r.memo)]))
      .toEqual([
        ['fee', -505, 47906746, '佣金+过户费'],
        ['sell', 499500, 47907251, `卖出 ${HELD}`],
        ['tax', -250, 47906496, '印花税'],
      ])
    const closes = await all('SELECT lot_id, qty, cost_cents, proceeds_cents, realized_pnl_cents, holding_days, dividend_tax_cents FROM paper_lot_closes WHERE sell_fill_id = ?', [String(fill?.id)])
    expect(closes.map((r) => [String(r.lot_id), Number(r.qty), Number(r.cost_cents), Number(r.proceeds_cents), Number(r.realized_pnl_cents), Number(r.holding_days), Number(r.dividend_tax_cents)]))
      .toEqual([['lot-fill-seed-held', 500, 500000, 499500, -500, 1, 0]])
    expect(await one('SELECT total_qty FROM paper_positions WHERE account_id = ? AND symbol_code = ?', [userId, HELD])).toBeUndefined()
    expect(Number((await one('SELECT cash_cents FROM paper_accounts WHERE id = ?', [userId]))?.cash_cents)).toBe(47906496)
    expect(Number((await one("SELECT COUNT(*) AS n FROM paper_audit_log WHERE action = 'order.intraday_filled'"))?.n)).toBe(2)
    expect((await one('SELECT status FROM paper_agent_runs WHERE id = ?', [runId]))?.status).toBe('executed')
    expect(await eventsFor(runId)).toEqual([['filled', '清仓成交 500 股 @9.99']])

    const again = await intraday.runPaperIntraday({ slot: '11:00', now: `${D2}T03:01:00.000Z` })
    expect(again).toEqual({ skipped: true, reason: 'ALREADY_EXECUTED', tradeDate: D2, slot: '11:00', runId, detail: {} })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(1)
  }, 20_000)

  it('记录 D2 净值基线，供后续风控回撤/日损读取', async () => {
    await repo.recordPaperNav({
      accountId: userId,
      tradeDate: D2,
      cashCents: 47_906_496,
      marketValueCents: 2_090_000,
      totalEquityCents: 49_996_496,
      now: `${D2}T03:01:00.000Z`,
    })
    const nav = await one('SELECT cash_cents, market_value_cents, total_equity_cents FROM paper_nav WHERE account_id = ? AND trade_date = ?', [userId, D2])
    expect(nav).toMatchObject({ cash_cents: 47906496, market_value_cents: 2090000, total_equity_cents: 49996496 })
  })

  it('D2 13:30：续跑时快照已过期则跳过该决策', async () => {
    const runId = runIdFor(D1, '13:30')
    await seedRunAndDecision({
      runId, slot: '13:30', symbol: SYMBOL, symbolName: '浦发银行', action: 'buy',
      plannedQty: 200, plannedPriceCents: 10450, stopPriceCents: 10200, positionQtyBefore: 200,
    })
    const result = await intraday.runPaperIntraday({ slot: '13:30', now: `${D2}T05:31:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D2, slot: '13:30', runId,
      decisions: 0, orders: 0, warnings: [],
      detail: { resumed: true, executed: 0, blocked: 0, skippedDecisions: 1, errors: 0 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(1)
    expect(await one('SELECT status, status_reason FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`]))
      .toMatchObject({ status: 'skipped', status_reason: 'STALE_QUOTE' })
    expect((await one('SELECT status FROM paper_agent_runs WHERE id = ?', [runId]))?.status).toBe('skipped')
    expect(await eventsFor(runId)).toEqual([['skipped', '盘中快照过期，未成交']])
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(3)
  }, 20_000)

  it('D2 14:30：模型输出不合法两次后失败留痕，重试成功只记持有', async () => {
    await seedQuote(SYMBOL, '浦发银行', 104.5, `${D2}T06:30:00.000Z`)
    llm.replies.push({ content: 'not-json' }, { content: 'not-json' })
    const runId = runIdFor(D1, '14:30')
    const now = `${D2}T06:31:00.000Z`
    const failed = await intraday.runPaperIntraday({ slot: '14:30', now })
    expect(failed).toEqual({
      skipped: true, reason: 'LLM_INVALID_OUTPUT', tradeDate: D2, slot: '14:30', runId,
      detail: { error: expect.stringContaining('模型输出不是完整 JSON') },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(3)

    const failedRow = await one('SELECT * FROM paper_agent_runs WHERE id = ?', [runId])
    expect(failedRow).toMatchObject({
      status: 'failed', error_code: 'LLM_INVALID_OUTPUT', raw_response: 'not-json',
      created_at: now, completed_at: now, bars_date: D1, plan_trade_date: D2,
      run_kind: 'intraday', slot: '14:30', trigger_source: 'scheduled',
    })
    expect(String(failedRow?.error_message)).toContain('模型输出不是完整 JSON')
    const attempts1 = await all('SELECT attempt_no, raw_response, error_message FROM paper_agent_attempts WHERE run_id = ? ORDER BY attempt_no', [runId])
    expect(attempts1.map((r) => [Number(r.attempt_no), String(r.raw_response), Boolean(r.error_message)]))
      .toEqual([[1, 'not-json', true], [2, 'not-json', true]])
    expect(await eventsFor(runId)).toEqual([
      ['planning', '开始生成盘中决策'],
      ['attempt_failed', '模型输出不完整'],
      ['attempt_failed', '模型输出不完整'],
      ['failed', '模型输出不完整'],
    ])

    const holdContent = planReply([{ symbol: SYMBOL, action: 'hold', conviction: 60, thesis: '等待信号' }], '盘中观望', '').content
    llm.replies.push({ content: holdContent })
    const retried = await intraday.runPaperIntraday({ slot: '14:30', now })
    expect(retried).toEqual({
      skipped: false, tradeDate: D2, slot: '14:30', runId,
      decisions: 1, orders: 0, warnings: [],
      detail: { marketView: '盘中观望', planned: 0, noted: 1, skippedDecisions: 0, executed: 0, blocked: 0, errors: 0, freshQuotes: 1 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(4)

    const retriedRow = await one('SELECT * FROM paper_agent_runs WHERE id = ?', [runId])
    expect(retriedRow).toMatchObject({
      status: 'skipped', trigger_source: 'retry', error_code: null, error_message: null,
      market_view: '盘中观望', review: '', created_at: now, raw_response: holdContent,
    })
    expect(JSON.parse(String(retriedRow?.decisions_json))).toEqual([
      { symbol: SYMBOL, action: 'hold', conviction: 60, status: 'noted', reason: null, qty: null, price: null },
    ])
    const attempts2 = await all('SELECT attempt_no, raw_response, error_message FROM paper_agent_attempts WHERE run_id = ? ORDER BY attempt_no', [runId])
    expect(attempts2.map((r) => [Number(r.attempt_no), r.error_message === null])).toEqual([[1, false], [2, false], [3, true]])
    expect(attempts2[2]?.raw_response).toBe(holdContent)
    expect(await eventsFor(runId)).toEqual([
      ['planning', '开始生成盘中决策'],
      ['attempt_failed', '模型输出不完整'],
      ['attempt_failed', '模型输出不完整'],
      ['failed', '模型输出不完整'],
      ['retry', '失败运行重新规划'],
      ['decision', `${SYMBOL} 持有（置信 60）`],
      ['planned', '盘中计划完成：1 条决策，0 条待执行'],
    ])
    const dec = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])
    expect(dec).toMatchObject({
      action: 'hold', status: 'noted', status_reason: null,
      planned_qty: null, planned_price_cents: null, stop_price_cents: null, position_qty_before: 200,
    })
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(3)
  }, 20_000)

  it('D3 10:00：基金 ETF 按份买入，费率与手数走基金口径', async () => {
    await seedQuote(FUND, '沪深300ETF', 4.08, `${D3}T02:00:00.000Z`, 20, 'eastmoney-live', 4.09, 0.24)
    llm.replies.push(planReply([{
      symbol: FUND, action: 'buy', conviction: 70, thesis: '配置宽基',
      evidence: ['证据一', '证据二'], counterEvidence: ['反证一'], invalidation: '跌破止损',
      plannedPriceCents: 408, stopPriceCents: 400,
    }], '盘中偏强基金'))
    const runId = runIdFor(D2, '10:00')
    const result = await intraday.runPaperIntraday({ slot: '10:00', now: `${D3}T02:01:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D3, slot: '10:00', runId,
      decisions: 1, orders: 1, warnings: [],
      detail: { marketView: '盘中偏强基金', planned: 1, noted: 0, skippedDecisions: 0, executed: 1, blocked: 0, errors: 0, freshQuotes: 1 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(5)

    const dec = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])
    expect(dec).toMatchObject({
      symbol_code: FUND, symbol_name: '沪深300ETF', action: 'buy', status: 'executed',
      planned_qty: 7300, planned_price_cents: 408, stop_price_cents: 400,
      position_qty_before: 0, decided_for_date: D3,
    })
    const order = await one('SELECT * FROM paper_orders WHERE client_request_id = ?', [`agent:adec-${runId}-1`])
    const fill = await one('SELECT * FROM paper_fills WHERE order_id = ?', [String(order?.id)])
    expect(fill).toMatchObject({
      qty: 7300, price_cents: 409, gross_cents: 2985700, commission_cents: 747,
      stamp_tax_cents: 0, transfer_fee_cents: 0, slippage_cents: 7300, total_fees_cents: 747,
      trade_date: D3, trade_time: '10:01', price_basis: 'intraday_quote',
      quote_trade_time: `${D3}T02:00:00.000Z`, quote_delay_seconds: 20, snapshot_id: `asnap-${runId}`,
    })
    const cash = await all('SELECT kind, amount_cents, balance_after_cents, memo FROM paper_cash_entries WHERE fill_id = ? ORDER BY id', [String(fill?.id)])
    expect(cash.map((r) => [String(r.kind), Number(r.amount_cents), Number(r.balance_after_cents), String(r.memo)]))
      .toEqual([
        ['buy', -2985700, 44920796, `买入 ${FUND}`],
        ['fee', -747, 44920049, '佣金+过户费'],
      ])
    const lot = await one('SELECT * FROM paper_tax_lots WHERE open_fill_id = ?', [String(fill?.id)])
    expect(lot).toMatchObject({ id: `lot-${String(fill?.id)}`, open_date: D3, qty: 7300, cost_total_cents: 2985700 })
    const positions = await all('SELECT symbol_code, total_qty, available_qty, frozen_qty, avg_cost_cents FROM paper_positions WHERE account_id = ? ORDER BY symbol_code', [userId])
    expect(positions.map((r) => [String(r.symbol_code), Number(r.total_qty), Number(r.available_qty), Number(r.frozen_qty), Number(r.avg_cost_cents)]))
      .toEqual([
        [FUND, 7300, 0, 7300, 409],
        [SYMBOL, 200, 200, 0, 10456],
      ])
    expect(Number((await one('SELECT cash_cents FROM paper_accounts WHERE id = ?', [userId]))?.cash_cents)).toBe(44920049)
    expect(await eventsFor(runId)).toEqual([
      ['planning', '开始生成盘中决策'],
      ['decision', `${FUND} 买入（置信 70）`],
      ['planned', '盘中计划完成：1 条决策，1 条待执行'],
      ['filled', '买入成交 7300 份 @4.09'],
    ])
    expect((await one('SELECT status FROM paper_agent_runs WHERE id = ?', [runId]))?.status).toBe('executed')
    expect(Number((await one("SELECT COUNT(*) AS n FROM paper_audit_log WHERE action = 'order.intraday_filled'"))?.n)).toBe(3)
    const limits = await all('SELECT symbol_code, limit_up_cents, limit_down_cents FROM paper_limit_price_daily WHERE trade_date = ? ORDER BY symbol_code', [D3])
    expect(limits.map((r) => [String(r.symbol_code), Number(r.limit_up_cents), Number(r.limit_down_cents)]))
      .toEqual([
        [FUND, 450, 368],
        [SYMBOL, 11495, 9405],
        [HELD, 1100, 900],
      ])
    const runRow = await one('SELECT decisions_json FROM paper_agent_runs WHERE id = ?', [runId])
    expect(JSON.parse(String(runRow?.decisions_json))).toEqual([
      { symbol: FUND, action: 'buy', conviction: 70, status: 'planned', reason: null, qty: 7300, price: 408 },
    ])
  }, 20_000)

  it('D3 11:00：跌破止损的买入跳过，T+1 冻结基金减仓跳过', async () => {
    await seedQuote(SYMBOL, '浦发银行', 104.5, `${D3}T03:00:00.000Z`)
    await seedQuote(FUND, '沪深300ETF', 4.10, `${D3}T03:00:00.000Z`, 20, 'eastmoney-live', 4.09, 0.24)
    llm.replies.push(planReply([
      {
        symbol: SYMBOL, action: 'buy', conviction: 70, thesis: '加仓',
        evidence: ['证据一'], counterEvidence: ['反证一'], invalidation: '跌破止损',
        plannedPriceCents: 10659, stopPriceCents: 10650,
      },
      {
        symbol: FUND, action: 'reduce', conviction: 60, thesis: '减仓',
        evidence: [], counterEvidence: [], invalidation: '测试', reducePct: 50,
      },
    ], '盘中震荡'))
    const runId = runIdFor(D2, '11:00')
    const result = await intraday.runPaperIntraday({ slot: '11:00', now: `${D3}T03:01:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D3, slot: '11:00', runId,
      decisions: 2, orders: 0, warnings: [],
      detail: { marketView: '盘中震荡', planned: 2, noted: 0, skippedDecisions: 2, executed: 0, blocked: 0, errors: 0, freshQuotes: 2 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(6)

    const dec1 = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])
    expect(dec1).toMatchObject({
      symbol_code: SYMBOL, action: 'buy', status: 'skipped', status_reason: 'STOP_HIT',
      planned_qty: 200, planned_price_cents: 10659, stop_price_cents: 10650,
    })
    const dec2 = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-2`])
    expect(dec2).toMatchObject({
      symbol_code: FUND, action: 'reduce', status: 'skipped', status_reason: 'NOT_AVAILABLE_T1',
      planned_qty: 3600, planned_price_cents: null, stop_price_cents: null, position_qty_before: 7300,
    })
    expect(await eventsFor(runId)).toEqual([
      ['planning', '开始生成盘中决策'],
      ['decision', `${SYMBOL} 买入（置信 70）`],
      ['decision', `${FUND} 减仓（置信 60）`],
      ['planned', '盘中计划完成：2 条决策，2 条待执行'],
      ['skipped', '现价 104.56 已不高于止损价 106.50，未成交'],
      ['skipped', '可卖数量为 0（T+1 或已冻结）'],
    ])
    expect((await one('SELECT status FROM paper_agent_runs WHERE id = ?', [runId]))?.status).toBe('skipped')
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(4)
  }, 20_000)

  it('D3 13:30：当日停牌标的在计划阶段就被拦下', async () => {
    await exec("UPDATE paper_market_status_daily SET is_suspended = 1, status_source = 'test' WHERE symbol_code = ? AND trade_date = ?", [SYMBOL, D3])
    await seedQuote(SYMBOL, '浦发银行', 104.5, `${D3}T05:30:00.000Z`)
    llm.replies.push(planReply([{
      symbol: SYMBOL, action: 'buy', conviction: 70, thesis: '回踩买入',
      evidence: ['证据一', '证据二'], counterEvidence: ['反证一'], invalidation: '跌破止损',
      plannedPriceCents: 10450, stopPriceCents: 10200,
    }], '盘中偏弱'))
    const runId = runIdFor(D2, '13:30')
    const result = await intraday.runPaperIntraday({ slot: '13:30', now: `${D3}T05:31:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D3, slot: '13:30', runId,
      decisions: 1, orders: 0, warnings: [],
      detail: { marketView: '盘中偏弱', planned: 0, noted: 0, skippedDecisions: 1, executed: 0, blocked: 0, errors: 0, freshQuotes: 1 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(7)

    const dec = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])
    expect(dec).toMatchObject({
      status: 'skipped', status_reason: 'DATA_BLOCKED',
      planned_qty: null, planned_price_cents: null, stop_price_cents: null, position_qty_before: 200,
    })
    const runRow = await one('SELECT * FROM paper_agent_runs WHERE id = ?', [runId])
    expect(runRow?.status).toBe('skipped')
    expect(JSON.parse(String(runRow?.decisions_json))).toEqual([
      { symbol: SYMBOL, action: 'buy', conviction: 70, status: 'skipped', reason: 'DATA_BLOCKED', qty: null, price: null },
    ])
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(4)
    expect(Number((await one("SELECT COUNT(*) AS n FROM paper_orders WHERE client_request_id LIKE 'agent:%'"))?.n)).toBe(3)
  }, 20_000)

  it('D3 14:30：涨停无法买入，最终账本只留三笔 agent 成交', async () => {
    await exec('UPDATE paper_market_status_daily SET is_suspended = 0 WHERE symbol_code = ? AND trade_date = ?', [SYMBOL, D3])
    await seedQuote(SYMBOL, '浦发银行', 114.95, `${D3}T06:30:00.000Z`, 15, 'eastmoney-live', 104.5, 9.95)
    llm.replies.push(planReply([{
      symbol: SYMBOL, action: 'buy', conviction: 70, thesis: '强势突破',
      evidence: ['证据一', '证据二'], counterEvidence: ['反证一'], invalidation: '跌破止损',
      plannedPriceCents: 11495, stopPriceCents: 11200,
    }], '盘中强势'))
    const runId = runIdFor(D2, '14:30')
    const result = await intraday.runPaperIntraday({ slot: '14:30', now: `${D3}T06:31:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D3, slot: '14:30', runId,
      decisions: 1, orders: 0, warnings: [],
      detail: { marketView: '盘中强势', planned: 1, noted: 0, skippedDecisions: 1, executed: 0, blocked: 0, errors: 0, freshQuotes: 1 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(8)

    const dec = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])
    expect(dec).toMatchObject({
      status: 'skipped', status_reason: 'LIMIT_UP',
      planned_qty: 200, planned_price_cents: 11495, stop_price_cents: 11200,
    })
    expect(await eventsFor(runId)).toEqual([
      ['planning', '开始生成盘中决策'],
      ['decision', `${SYMBOL} 买入（置信 70）`],
      ['planned', '盘中计划完成：1 条决策，1 条待执行'],
      ['skipped', '涨停无法买入'],
    ])
    expect((await one('SELECT status FROM paper_agent_runs WHERE id = ?', [runId]))?.status).toBe('skipped')
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(4)
    expect(Number((await one("SELECT COUNT(*) AS n FROM paper_orders WHERE client_request_id LIKE 'agent:%'"))?.n)).toBe(3)

    const fills = await all(
      `SELECT f.trade_date, f.symbol_code, f.side, f.qty, f.price_cents, f.total_fees_cents
       FROM paper_fills f JOIN paper_orders o ON o.id = f.order_id
       WHERE o.client_request_id LIKE 'agent:%' ORDER BY f.trade_date, f.trade_time`,
    )
    expect(fills.map((r) => [String(r.trade_date), String(r.symbol_code), String(r.side), Number(r.qty), Number(r.price_cents), Number(r.total_fees_cents)]))
      .toEqual([
        [D2, SYMBOL, 'buy', 200, 10456, 544],
        [D2, HELD, 'sell', 500, 999, 755],
        [D3, FUND, 'buy', 7300, 409, 747],
      ])
    const positions = await all('SELECT symbol_code, total_qty, available_qty, frozen_qty, avg_cost_cents FROM paper_positions WHERE account_id = ? ORDER BY symbol_code', [userId])
    expect(positions.map((r) => [String(r.symbol_code), Number(r.total_qty), Number(r.available_qty), Number(r.frozen_qty), Number(r.avg_cost_cents)]))
      .toEqual([
        [FUND, 7300, 0, 7300, 409],
        [SYMBOL, 200, 200, 0, 10456],
      ])
  }, 20_000)

  it('D4 准备：补齐 D3/D4 日线与市场概况', async () => {
    await exec(
      `INSERT INTO trading_calendar (trade_date, is_open, source_id, updated_at) VALUES (?, 1, 'test', ?)
       ON CONFLICT(trade_date) DO UPDATE SET is_open = 1, source_id = 'test', updated_at = excluded.updated_at`,
      [D4, now0],
    )
    for (const code of [SYMBOL, FUND, HELD, BENCH]) await insertBar(code, D3, barSpec(code, 91))
    for (const code of [FUND, BENCH]) await insertBar(code, D4, barSpec(code, 92))
    await exec(
      `INSERT INTO market_overview (trade_date, breadth_json, turnover_json, source_id, is_demo, created_at)
       VALUES (?, ?, '{}', 'test', 0, ?)`,
      [D3, JSON.stringify({ up: 3000, flat: 200, down: 1800 }), now0],
    )
    expect(Number((await one('SELECT COUNT(*) AS n FROM market_bars WHERE trade_date = ?', [D3]))?.n)).toBe(4)
    expect(Number((await one('SELECT COUNT(*) AS n FROM market_bars WHERE trade_date = ?', [D4]))?.n)).toBe(2)
  })

  it('D4 风控快照：livePriceOf 用实时价重估持仓并按前收净值算日损与回撤', async () => {
    const snapOf = (s: Awaited<ReturnType<typeof repo.loadPaperRiskSnapshot>>) => ({
      navCents: s.navCents,
      dailyLossBp: s.dailyLossBp,
      drawdownBp: s.drawdownBp,
      dailyOrders: s.dailyOrders,
      dailyNewPositions: s.dailyNewPositions,
      pendingBuyCents: s.pendingBuyCents,
      missingPriceSymbols: s.missingPriceSymbols,
      positions: s.positions.map((p) => [p.symbolCode, p.marketValueCents, p.totalQty, p.availableQty]),
    })
    const up = await repo.loadPaperRiskSnapshot({
      accountId: userId, tradeDate: D3,
      livePriceOf: (code) => (code === SYMBOL ? 10500 : null),
    })
    expect(snapOf(up)).toEqual({
      navCents: 50_005_749, dailyLossBp: 0, drawdownBp: 0,
      dailyOrders: 1, dailyNewPositions: 1, pendingBuyCents: 0, missingPriceSymbols: [],
      positions: [[FUND, 2_985_700, 7300, 0], [SYMBOL, 2_100_000, 200, 200]],
    })
    const down = await repo.loadPaperRiskSnapshot({
      accountId: userId, tradeDate: D3,
      livePriceOf: (code) => (code === SYMBOL ? 10000 : null),
    })
    expect(snapOf(down)).toMatchObject({ navCents: 49_905_749, dailyLossBp: 18, drawdownBp: 19 })
    const close = await repo.loadPaperRiskSnapshot({ accountId: userId, tradeDate: D3 })
    expect(snapOf(close)).toEqual({
      navCents: 49_996_496, dailyLossBp: 1, drawdownBp: 1,
      dailyOrders: 1, dailyNewPositions: 1, pendingBuyCents: 0, missingPriceSymbols: [],
      positions: [[FUND, 2_985_700, 7300, 0], [SYMBOL, 2_091_000, 200, 200]],
    })
  }, 20_000)

  it('D4 盘后评估：盘中成交按成交价与成交后 K 线计分，未成交决策不产出样本', async () => {
    const result = await agentMod.runPaperAgentOutcomes({
      tradeDate: D4, now: `${D4}T08:00:00.000Z`, allowNetwork: false,
    })
    expect(result).toEqual({ skipped: false, tradeDate: D4, detail: { evaluated: 3 } })
    const rows = await all('SELECT * FROM paper_agent_outcomes ORDER BY decision_id')
    expect(rows.map((r) => [String(r.decision_id), Number(r.horizon_days)])).toEqual([
      [`adec-${runIdFor(D1, '10:00')}-1`, 1],
      [`adec-${runIdFor(D1, '11:00')}-1`, 1],
      [`adec-${runIdFor(D2, '10:00')}-1`, 1],
    ])
    const byId = (id: string) => rows.find((r) => r.decision_id === id)
    expect(byId(`adec-${runIdFor(D1, '10:00')}-1`)).toMatchObject({
      entry_date: D2, evaluate_date: D3, entry_price_cents: 10456, end_price_cents: 10455,
      return_bp: -1, benchmark_return_bp: 3, alpha_bp: -4,
      max_favorable_bp: 190, max_adverse_bp: -192,
      direction_hit: 0, alpha_hit: 0, invalidation_hit: 0,
      data_quality: 'pass', notes: 'entry:fill; action:buy; bars:2/2',
      evaluated_at: `${D4}T08:00:00.000Z`,
    })
    expect(byId(`adec-${runIdFor(D1, '11:00')}-1`)).toMatchObject({
      entry_date: D2, evaluate_date: D3, entry_price_cents: 999, end_price_cents: 1000,
      return_bp: 10, benchmark_return_bp: 3, alpha_bp: 7,
      max_favorable_bp: 210, max_adverse_bp: -190,
      direction_hit: 0, alpha_hit: 0, invalidation_hit: null,
      data_quality: 'pass', notes: 'entry:fill; action:exit; bars:2/2',
    })
    expect(byId(`adec-${runIdFor(D2, '10:00')}-1`)).toMatchObject({
      entry_date: D3, evaluate_date: D4, entry_price_cents: 409, end_price_cents: 409,
      return_bp: 0, benchmark_return_bp: 3, alpha_bp: -3,
      max_favorable_bp: 49, max_adverse_bp: -49,
      direction_hit: 0, alpha_hit: 0, invalidation_hit: 0,
      data_quality: 'pass', notes: 'entry:fill; action:buy; bars:2/2',
    })
  }, 20_000)

  it('D4 10:00：模型调用慢于 1 分钟时成交按实际流逝时间取价并记录', async () => {
    await seedQuote(HELD, '白云机场', 10.0, `${D4}T02:00:00.000Z`)
    const content = planReply([{
      symbol: HELD, action: 'buy', conviction: 70, thesis: '回踩买入',
      evidence: ['证据一', '证据二'], counterEvidence: ['反证一'], invalidation: '跌破止损',
      plannedPriceCents: 1000, stopPriceCents: 950,
    }]).content
    llm.chatCompletion.mockImplementationOnce(async () => {
      await seedQuote(HELD, '白云机场', 10.0, `${D4}T02:03:00.000Z`)
      vi.setSystemTime(new Date(Date.parse(now0) + 180_000))
      return { content, finishReason: 'stop', usage: { prompt_tokens: 100, completion_tokens: 50 }, model: 'deepseek-chat' }
    })
    const runId = runIdFor(D3, '10:00')
    const result = await intraday.runPaperIntraday({ slot: '10:00', now: `${D4}T02:01:00.000Z` })
    vi.setSystemTime(new Date(now0))
    expect(result).toEqual({
      skipped: false, tradeDate: D4, slot: '10:00', runId,
      decisions: 1, orders: 1, warnings: [],
      detail: { marketView: '盘中偏强', planned: 1, noted: 0, skippedDecisions: 0, executed: 1, blocked: 0, errors: 0, freshQuotes: 1 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(9)

    const runRow = await one('SELECT * FROM paper_agent_runs WHERE id = ?', [runId])
    expect(runRow).toMatchObject({
      status: 'executed', trigger_source: 'scheduled', bars_date: D3, plan_trade_date: D4,
      run_kind: 'intraday', slot: '10:00', market_view: '盘中偏强', review: '测试复盘',
      error_code: null, error_message: null,
      created_at: `${D4}T02:01:00.000Z`, completed_at: `${D4}T02:04:00.000Z`,
    })
    expect(JSON.parse(String(runRow?.decisions_json))).toEqual([
      { symbol: HELD, action: 'buy', conviction: 70, status: 'planned', reason: null, qty: 2900, price: 1000 },
    ])
    const dec = await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])
    expect(dec).toMatchObject({
      seq: 1, symbol_code: HELD, symbol_name: '白云机场', action: 'buy', conviction: 70,
      status: 'executed', status_reason: null, planned_qty: 2900, planned_price_cents: 1000,
      stop_price_cents: 950, position_qty_before: 0, decided_for_date: D4, card_id: null,
    })
    const order = await one('SELECT * FROM paper_orders WHERE client_request_id = ?', [`agent:adec-${runId}-1`])
    expect(order).toMatchObject({
      side: 'buy', order_type: 'intraday_market', qty: 2900, status: 'filled',
      target_trade_date: D4, actor: 'user', card_id: null, card_version: null, is_demo: 0,
      confirmed_at: `${D4}T02:04:00.000Z`, cutoff_at: `${D4}T02:04:00.000Z`,
      settled_at: `${D4}T02:04:00.000Z`, created_at: `${D4}T02:04:00.000Z`, updated_at: `${D4}T02:04:00.000Z`,
    })
    const fill = await one('SELECT * FROM paper_fills WHERE order_id = ?', [String(order?.id)])
    expect(fill).toMatchObject({
      id: `fill-${String(order?.id)}`, qty: 2900, price_cents: 1001, gross_cents: 2902900,
      commission_cents: 726, stamp_tax_cents: 0, transfer_fee_cents: 30, slippage_cents: 2900,
      total_fees_cents: 756, trade_date: D4, trade_time: '10:04',
      settled_at: `${D4}T02:04:00.000Z`, created_at: `${D4}T02:04:00.000Z`,
      price_basis: 'intraday_quote', price_source_id: 'eastmoney-live',
      bar_fetched_at: null, bar_hash: null, snapshot_id: `asnap-${runId}`,
      quote_trade_time: `${D4}T02:03:00.000Z`, quote_source_id: 'eastmoney-live', quote_delay_seconds: 15,
    })
    const cash = await all('SELECT kind, amount_cents, balance_after_cents, memo FROM paper_cash_entries WHERE fill_id = ? ORDER BY id', [String(fill?.id)])
    expect(cash.map((r) => [String(r.kind), Number(r.amount_cents), Number(r.balance_after_cents), String(r.memo)]))
      .toEqual([
        ['buy', -2902900, 42017149, `买入 ${HELD}`],
        ['fee', -756, 42016393, '佣金+过户费'],
      ])
    const lot = await one('SELECT * FROM paper_tax_lots WHERE open_fill_id = ?', [String(fill?.id)])
    expect(lot).toMatchObject({ id: `lot-${String(fill?.id)}`, open_date: D4, qty: 2900, cost_total_cents: 2902900 })
    const positions = await all('SELECT symbol_code, total_qty, available_qty, frozen_qty, avg_cost_cents FROM paper_positions WHERE account_id = ? ORDER BY symbol_code', [userId])
    expect(positions.map((r) => [String(r.symbol_code), Number(r.total_qty), Number(r.available_qty), Number(r.frozen_qty), Number(r.avg_cost_cents)]))
      .toEqual([
        [FUND, 7300, 7300, 0, 409],
        [SYMBOL, 200, 200, 0, 10456],
        [HELD, 2900, 0, 2900, 1001],
      ])
    expect(Number((await one('SELECT cash_cents FROM paper_accounts WHERE id = ?', [userId]))?.cash_cents)).toBe(42016393)
    expect(Number((await one("SELECT COUNT(*) AS n FROM paper_audit_log WHERE action = 'order.intraday_filled'"))?.n)).toBe(4)
    expect(await one('SELECT trade_date, as_of, dataset_version FROM paper_snapshots WHERE id = ?', [`asnap-${runId}`]))
      .toMatchObject({ trade_date: D4, as_of: `${D4}T02:04:00.000Z`, dataset_version: `agent:${D3}` })
    expect(await eventsFor(runId)).toEqual([
      ['planning', '开始生成盘中决策'],
      ['decision', `${HELD} 买入（置信 70）`],
      ['planned', '盘中计划完成：1 条决策，1 条待执行'],
      ['filled', '买入成交 2900 股 @10.01'],
    ])
    const attempts = await all('SELECT attempt_no, raw_response, error_message FROM paper_agent_attempts WHERE run_id = ? ORDER BY attempt_no', [runId])
    expect(attempts.map((r) => [Number(r.attempt_no), String(r.raw_response), r.error_message])).toEqual([[1, content, null]])
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(5)
  }, 20_000)

  it('D4 11:00：陈旧 planning 运行被接管重规划，持有决策只记备注', async () => {
    const runId = runIdFor(D3, '11:00')
    await exec(
      `INSERT INTO paper_agent_runs (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status, model, prompt_version, input_json, decisions_json, run_kind, slot, created_at)
       VALUES (?, ?, ?, ?, ?, 'scheduled', 'planning', 'deepseek-chat', 'paper-agent-intraday-v1', '{}', '[]', 'intraday', '11:00', ?)`,
      [runId, expId, userId, D3, D4, `${D4}T02:40:00.000Z`],
    )
    await seedQuote(SYMBOL, '浦发银行', 104.5, `${D4}T03:00:00.000Z`)
    llm.replies.push(planReply([{ symbol: SYMBOL, action: 'hold', conviction: 60, thesis: '等待信号' }], '盘中观望', ''))
    const result = await intraday.runPaperIntraday({ slot: '11:00', now: `${D4}T03:01:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D4, slot: '11:00', runId,
      decisions: 1, orders: 0, warnings: [],
      detail: { marketView: '盘中观望', planned: 0, noted: 1, skippedDecisions: 0, executed: 0, blocked: 0, errors: 0, freshQuotes: 1 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(10)

    const runRow = await one('SELECT * FROM paper_agent_runs WHERE id = ?', [runId])
    expect(runRow).toMatchObject({
      status: 'skipped', trigger_source: 'retry', error_code: null, error_message: null,
      created_at: `${D4}T02:40:00.000Z`, completed_at: `${D4}T03:01:00.000Z`,
      market_view: '盘中观望', review: '',
    })
    expect(JSON.parse(String(runRow?.decisions_json))).toEqual([
      { symbol: SYMBOL, action: 'hold', conviction: 60, status: 'noted', reason: null, qty: null, price: null },
    ])
    expect(await eventsFor(runId)).toEqual([
      ['retry', '失败运行重新规划'],
      ['decision', `${SYMBOL} 持有（置信 60）`],
      ['planned', '盘中计划完成：1 条决策，0 条待执行'],
    ])
    expect(await one('SELECT * FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`])).toMatchObject({
      action: 'hold', status: 'noted', status_reason: null,
      planned_qty: null, planned_price_cents: null, stop_price_cents: null,
      position_qty_before: 200, decided_for_date: D4,
    })
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(5)
  }, 20_000)

  it('D4 13:30：续跑缺当日有效涨跌停价时按缺价跳过并记录风控状态', async () => {
    await exec('DELETE FROM paper_limit_price_daily WHERE symbol_code = ? AND trade_date = ?', [FUND, D4])
    const runId = runIdFor(D3, '13:30')
    await seedRunAndDecision({
      runId, slot: '13:30', symbol: FUND, symbolName: '沪深300ETF', action: 'buy',
      plannedQty: 1000, plannedPriceCents: 409, stopPriceCents: 400, positionQtyBefore: 7300,
      tradeDate: D4, barsDate: D3,
    })
    await seedQuote(FUND, '沪深300ETF', 4.09, `${D4}T05:30:00.000Z`)
    const result = await intraday.runPaperIntraday({ slot: '13:30', now: `${D4}T05:31:00.000Z` })
    expect(result).toEqual({
      skipped: false, tradeDate: D4, slot: '13:30', runId,
      decisions: 0, orders: 0, warnings: [],
      detail: { resumed: true, executed: 0, blocked: 0, skippedDecisions: 1, errors: 0 },
    })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(10)
    expect(await one('SELECT status, status_reason FROM paper_agent_decisions WHERE id = ?', [`adec-${runId}-1`]))
      .toMatchObject({ status: 'skipped', status_reason: 'MISSING_PRICE' })
    expect((await one('SELECT status FROM paper_agent_runs WHERE id = ?', [runId]))?.status).toBe('skipped')
    expect(await eventsFor(runId)).toEqual([['skipped', '缺少当日有效涨跌停价，未成交']])
    expect(await one('SELECT kill_switch, kill_reason, missing_price_since, data_quality, updated_at FROM paper_risk_state WHERE account_id = ?', [userId]))
      .toMatchObject({
        kill_switch: 0, kill_reason: null, missing_price_since: D4, data_quality: 'fail',
        updated_at: `${D4}T05:31:00.000Z`,
      })
    const riskEvents = await all('SELECT rule, severity, action, data_quality, message, order_id, card_id, detail_json, created_at FROM paper_risk_events ORDER BY id')
    expect(riskEvents).toHaveLength(1)
    expect(riskEvents[0]).toMatchObject({
      rule: 'missing_price', severity: 'block', action: 'block_buys', data_quality: 'fail',
      message: `盘中缺少 ${FUND} 当日有效涨跌停价，决策按缺价跳过`,
      order_id: null, card_id: null, detail_json: '{}', created_at: `${D4}T05:31:00.000Z`,
    })
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(5)
  }, 20_000)

  it('D4 14:30：模型调用期间账户被暂停，计划作废不落决策', async () => {
    await seedQuote(SYMBOL, '浦发银行', 104.5, `${D4}T06:30:00.000Z`)
    const content = planReply([{
      symbol: SYMBOL, action: 'buy', conviction: 70, thesis: '回踩买入',
      evidence: ['证据一', '证据二'], counterEvidence: ['反证一'], invalidation: '跌破止损',
      plannedPriceCents: 10450, stopPriceCents: 10200,
    }]).content
    llm.chatCompletion.mockImplementationOnce(async () => {
      await experimentMod.pausePaperExperiment({
        experimentId: expId, reason: '盘中暂停测试', now: `${D4}T06:32:00.000Z`,
      })
      return { content, finishReason: 'stop', usage: { prompt_tokens: 100, completion_tokens: 50 }, model: 'deepseek-chat' }
    })
    const runId = runIdFor(D3, '14:30')
    const result = await intraday.runPaperIntraday({ slot: '14:30', now: `${D4}T06:31:00.000Z` })
    expect(result).toEqual({ skipped: true, reason: 'ACCOUNT_INACTIVE', tradeDate: D4, slot: '14:30', runId, detail: {} })
    expect(llm.chatCompletion).toHaveBeenCalledTimes(11)

    const runRow = await one('SELECT * FROM paper_agent_runs WHERE id = ?', [runId])
    expect(runRow).toMatchObject({
      status: 'failed', error_code: 'ACCOUNT_INACTIVE', error_message: '账户或授权已失效，未执行',
      created_at: `${D4}T06:31:00.000Z`, completed_at: `${D4}T06:31:00.000Z`,
      bars_date: D3, plan_trade_date: D4, run_kind: 'intraday', slot: '14:30', trigger_source: 'scheduled',
    })
    expect(await eventsFor(runId)).toEqual([
      ['planning', '开始生成盘中决策'],
      ['failed', '账户或授权已失效，未执行'],
    ])
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_agent_decisions WHERE run_id = ?', [runId]))?.n)).toBe(0)
    expect(Number((await one('SELECT COUNT(*) AS n FROM paper_orders'))?.n)).toBe(5)
    expect((await one('SELECT status FROM paper_accounts WHERE id = ?', [userId]))?.status).toBe('paused')
    expect((await one('SELECT status FROM paper_experiments WHERE id = ?', [expId]))?.status).toBe('paused')
    const attempts = await all('SELECT attempt_no, raw_response, error_message FROM paper_agent_attempts WHERE run_id = ? ORDER BY attempt_no', [runId])
    expect(attempts.map((r) => [Number(r.attempt_no), String(r.raw_response), r.error_message])).toEqual([[1, content, null]])
  }, 20_000)

  afterAll(async () => {
    vi.useRealTimers()
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
