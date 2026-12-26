import crypto from 'crypto'
import { getDb } from '../db'
import { INTRADAY_SLOTS, intradaySlotAt, shanghaiClock } from '../cockpit/market-hours'
import { chatCompletion } from '../llm/client'
import { getEffectiveLlmConfig } from '../llm/config'
import { paperRequestHash } from './api'
import {
  accountOf,
  AGENT_ACTION_LABEL,
  buildAgentContext,
  classifyAgentPlanFailure,
  deriveAgentRunStatus,
  insertAgentEvent,
  markDecisionExecuted,
  markDecisionSkipped,
  MAX_ATTEMPTS,
  normalizeAgentPlan,
  parseAgentPlanResponse,
  PLAN_LLM_MAX_TOKENS,
  PLAN_LLM_TIMEOUT_MS,
  STALE_PLANNING_MS,
  systemPrompt,
  type AgentAction,
  type AgentConn,
  type AgentContextPayload,
  type AgentNav,
  type AgentPlanFailureCode,
  type AgentSymbolSnapshot,
  type NormalizedAgentPlan,
} from './agent'
import { addPaperTradingDays, ensurePaperCalendar, hasMarketDataForDate, isPaperTradingDay } from './calendar'
import { AGENT_FAILURE_REASON } from './labels'
import {
  allocateSellToLots,
  derivePositions,
  PaperLedgerError,
  type CashEntryKind,
  type LedgerLotClose,
  type LedgerPosition,
} from './ledger'
import { calcFees, isFundBoard, lotRuleFor, resolveTradePrice, sizeBuyQuantity, theoreticalLimitPrices } from './market'
import { ensurePaperMarketData } from './market-data'
import { floorDiv } from './money'
import { insertOrderEvent } from './orders'
import {
  getActivePaperExperiment,
  getPaperExperimentPolicy,
  getPaperRiskState,
  hasActivePaperAuthorization,
  listPaperAccounts,
  loadLatestRealtimeQuoteRows,
  loadPaperLedger,
  loadPaperMarketInputs,
  loadPaperRiskSnapshot,
  loadPaperSymbolContext,
  loadPendingDividendGrossByLot,
  PaperRepoError,
  refreshPaperAccountCash,
  refreshPaperPositions,
  recordPaperRiskEvent,
  setPaperKillSwitch,
  writePaperAudit,
  type PaperAccountRow,
  type RealtimeQuoteRow,
} from './repo'
import { evaluateRisk } from './risk'
import type { PaperPolicy, PaperSide } from './types'

/**
 * 投资顾问盘中自动交易：每个检查点在盘中快照价上直接决策并立即成交，
 * 盘后（17:35）制定次日计划、次日 08:30 执行的委托链路保持不变。
 */

export const INTRADAY_PROMPT_VERSION = 'paper-agent-intraday-v1'
/** 快照行情比当前时间早超过 5 分钟即视为过期，不能用来成交。 */
export const MAX_QUOTE_AGE_MS = 5 * 60_000
const MAX_CLOCK_SKEW_MS = 60_000

type Row = Record<string, unknown>
const str = (v: unknown, d = ''): string => (v == null ? d : String(v))
const num = (v: unknown, d = 0): number => (Number.isFinite(Number(v)) ? Number(v) : d)
const pad2 = (n: number): string => String(n).padStart(2, '0')
function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** 同一交易日内且未过期的快照才能当现价成交。 */
export function freshQuote(
  quote: RealtimeQuoteRow | undefined,
  tradeDate: string,
  nowMs: number,
): RealtimeQuoteRow | null {
  if (!quote || !(quote.priceCents > 0)) return null
  const at = Date.parse(quote.tradeTime)
  if (!Number.isFinite(at)) return null
  // trade_time 是 ISO UTC；按上海时区日期判断是否属于今天，跨日落库的旧行情不能用。
  if (shanghaiClock(new Date(at)).date !== tradeDate) return null
  if (nowMs - at > MAX_QUOTE_AGE_MS || at - nowMs > MAX_CLOCK_SKEW_MS) return null
  return quote
}

export interface PaperIntradayJobResult {
  skipped: boolean
  reason?: string
  tradeDate: string
  slot: string
  runId?: string
  decisions?: number
  orders?: number
  warnings?: string[]
  detail: Record<string, unknown>
}

async function overlayIntradayContext(input: {
  context: AgentContextPayload
  policy: PaperPolicy
  nav: Pick<AgentNav, 'cashCents' | 'frozenCashCents'>
  tradeDate: string
  slot: string
  now: string
  nowMs: number
  quoteRows: Record<string, RealtimeQuoteRow>
}): Promise<{ freshQuotes: number }> {
  const { context, tradeDate, nowMs } = input
  let freshQuotes = 0
  for (const symbol of context.symbols) {
    const quote = freshQuote(input.quoteRows[symbol.symbolCode], tradeDate, nowMs)
    symbol.intradayQuote = quote
      ? {
          priceCents: quote.priceCents,
          tradeTime: quote.tradeTime,
          delaySeconds: quote.delaySeconds,
          changePct: quote.changePct,
        }
      : null
    if (quote) freshQuotes += 1
    const today = await loadPaperSymbolContext(symbol.symbolCode, tradeDate)
    if (today.meta) {
      symbol.name = today.meta.name
      symbol.board = today.meta.board
      symbol.industryName = today.meta.industryName
      symbol.isSt = Boolean(today.meta.isSt || today.status?.isSt)
      symbol.delisted = Boolean(today.meta.delistDate)
      symbol.assetKind = isFundBoard(today.meta.board) ? 'fund' : 'stock'
    }
    if (today.status) symbol.isSuspended = Boolean(today.status.isSuspended)
    if (quote && symbol.avgCostCents && symbol.avgCostCents > 0) {
      symbol.unrealizedPnlBp = Math.round((quote.priceCents - symbol.avgCostCents) * 10_000 / symbol.avgCostCents)
    }
  }

  let marketValueCents = 0
  for (const position of context.account.positions) {
    const quote = freshQuote(input.quoteRows[position.symbolCode], tradeDate, nowMs)
    position.intradayPriceCents = quote?.priceCents ?? null
    if (quote) {
      position.marketValueCents = quote.priceCents * position.totalQty
      position.unrealizedPnlBp = position.avgCostCents > 0
        ? Math.round((quote.priceCents - position.avgCostCents) * 10_000 / position.avgCostCents)
        : null
    }
    marketValueCents += position.marketValueCents
  }
  const navCents = input.nav.cashCents + input.nav.frozenCashCents + marketValueCents
  context.account.navCents = navCents
  const sleeve = input.policy.risk.sleeve
  if (context.account.sleeve && sleeve && navCents > 0) {
    const satelliteCapCents = floorDiv(navCents * sleeve.satelliteBp, 10_000)
    context.account.sleeve = {
      satelliteCapCents,
      satelliteUsedCents: marketValueCents,
      satelliteRemainingCents: Math.max(0, satelliteCapCents - marketValueCents),
    }
  }
  context.intraday = { slot: input.slot, asOf: input.now }
  return { freshQuotes }
}

function buildIntradayUserMessage(context: AgentContextPayload, slot: string, feedback?: string): string {
  const payload = JSON.stringify(context, null, 2)
  const lead = `现在是 ${context.planTradeDate} ${slot} 盘中检查点，以下是最新盘中快照与账户数据（intradayQuote 为延迟行情），请决定此刻立即执行的交易。`
  if (!feedback) return `${lead}\n\n${payload}`
  return [
    lead,
    `上一次输出未通过校验：${feedback}`,
    '请只输出修正后的 JSON。',
    payload,
  ].join('\n\n')
}

async function ensureIntradayRun(input: {
  experimentId: string
  accountId: string
  runId: string
  barsDate: string
  tradeDate: string
  slot: string
  triggerSource: 'scheduled' | 'manual' | 'retry'
  model: string | null
  inputJson: string
  now: string
}): Promise<{ attemptStart: number; skipped?: string }> {
  const db = await getDb()
  const existing = await db.execute({
    sql: 'SELECT status, created_at FROM paper_agent_runs WHERE id = ?',
    args: [input.runId],
  })
  if (existing.rows.length) {
    const row = existing.rows[0]
    const status = str(row.status)
    let retryable = status === 'failed'
    if (status === 'planning') {
      // 事件时间比 created_at 更准：重试开始会写一条 retry 事件。
      const eventR = await db.execute({
        sql: 'SELECT created_at FROM paper_agent_events WHERE run_id = ? ORDER BY id DESC LIMIT 1',
        args: [input.runId],
      })
      const lastAt = Date.parse(str(eventR.rows[0]?.created_at) || str(row.created_at))
      const stale = Number.isFinite(lastAt) && Date.parse(input.now) - lastAt >= STALE_PLANNING_MS
      if (!stale) return { attemptStart: 1, skipped: 'ALREADY_PLANNING' }
      retryable = true
    }
    if (!retryable) return { attemptStart: 1, skipped: `ALREADY_${status.toUpperCase()}` }
    const decisionsR = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM paper_agent_decisions WHERE run_id = ?',
      args: [input.runId],
    })
    if (num(decisionsR.rows[0]?.n) > 0) {
      await db.execute({
        sql: `UPDATE paper_agent_runs SET status = 'failed', error_code = 'PARTIAL_PLAN',
              error_message = '上次运行已写入部分决策，禁止重试以保留审计一致性', completed_at = ?
              WHERE id = ?`,
        args: [input.now, input.runId],
      })
      await insertAgentEvent(db, input.runId, null, 'failed', '存在部分决策，拒绝重试', {}, input.now)
      return { attemptStart: 1, skipped: 'FAILED_WITH_PARTIAL_DATA' }
    }
    const attemptsR = await db.execute({
      sql: 'SELECT COALESCE(MAX(attempt_no), 0) AS n FROM paper_agent_attempts WHERE run_id = ?',
      args: [input.runId],
    })
    await db.execute({
      sql: `UPDATE paper_agent_runs SET status = 'planning', trigger_source = 'retry',
            model = ?, input_json = ?, error_code = NULL, error_message = NULL, completed_at = NULL
            WHERE id = ?`,
      args: [input.model, input.inputJson, input.runId],
    })
    await insertAgentEvent(db, input.runId, null, 'retry', '失败运行重新规划', { slot: input.slot }, input.now)
    return { attemptStart: num(attemptsR.rows[0]?.n) + 1 }
  }
  await db.execute({
    sql: `INSERT INTO paper_agent_runs
      (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status,
       model, prompt_version, input_json, decisions_json, run_kind, slot, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'planning', ?, ?, ?, '[]', 'intraday', ?, ?)`,
    args: [
      input.runId, input.experimentId, input.accountId, input.barsDate, input.tradeDate,
      input.triggerSource, input.model, INTRADAY_PROMPT_VERSION, input.inputJson, input.slot, input.now,
    ],
  })
  await insertAgentEvent(db, input.runId, null, 'planning', '开始生成盘中决策', { slot: input.slot }, input.now)
  return { attemptStart: 1 }
}

/** 盘中计划整体落库：快照、决策、运行状态同一事务，失败则什么都不留，重试可干净重跑。 */
async function persistIntradayPlan(input: {
  runId: string
  experimentId: string
  accountId: string
  barsDate: string
  tradeDate: string
  slot: string
  plan: NormalizedAgentPlan
  symbols: AgentSymbolSnapshot[]
  context: AgentContextPayload
  runsWarnings: string[]
  rawResponse: string
  usageJson: string | null
  now: string
}): Promise<{ inserted: number; plannedTrades: number; status: 'planned' | 'skipped' }> {
  const db = await getDb()
  const snapshotId = `asnap-${input.runId}`
  const facts = {
    barsDate: input.barsDate,
    planTradeDate: input.tradeDate,
    slot: input.slot,
    promptVersion: INTRADAY_PROMPT_VERSION,
    gate: input.context.market,
    limits: input.context.limits,
    warnings: input.runsWarnings,
  }
  let inserted = 0
  const tx = await db.transaction('write')
  try {
    await tx.execute({
      sql: `INSERT OR IGNORE INTO paper_snapshots
        (id, experiment_id, as_of, trade_date, universe_json, dataset_version, source_manifest_json,
         quality_json, facts_json, content_hash, is_demo, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      args: [
        snapshotId, input.experimentId, input.now, input.tradeDate,
        JSON.stringify(input.symbols.map((s) => s.symbolCode)), `agent:${input.barsDate}`,
        JSON.stringify({ barsDate: input.barsDate, promptVersion: INTRADAY_PROMPT_VERSION, slot: input.slot }),
        JSON.stringify({ quality: input.context.market.quality, warnings: input.runsWarnings }),
        JSON.stringify(facts),
        crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex'), input.now,
      ],
    })
    for (const decision of input.plan.decisions) {
      const decisionId = `adec-${input.runId}-${decision.seq}`
      const r = await tx.execute({
        sql: `INSERT OR IGNORE INTO paper_agent_decisions
          (id, run_id, experiment_id, account_id, seq, symbol_code, symbol_name, action, conviction,
           thesis, evidence_json, counter_evidence_json, invalidation, planned_qty, planned_price_cents,
           stop_price_cents, position_qty_before, card_id, status, status_reason, decided_for_date,
           created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        args: [
          decisionId, input.runId, input.experimentId, input.accountId, decision.seq,
          decision.symbolCode, decision.symbolName, decision.action, decision.conviction, decision.thesis,
          JSON.stringify(decision.evidence), JSON.stringify(decision.counterEvidence), decision.invalidation,
          decision.plannedQty, decision.plannedPriceCents, decision.stopPriceCents, decision.positionQtyBefore,
          decision.status, decision.statusReason, input.tradeDate, input.now, input.now,
        ],
      })
      if ((r.rowsAffected ?? 0) > 0) {
        inserted += 1
        await insertAgentEvent(
          tx, input.runId, decisionId, 'decision',
          `${decision.symbolCode} ${AGENT_ACTION_LABEL[decision.action]}（置信 ${decision.conviction}）`,
          { status: decision.status, reason: decision.statusReason, slot: input.slot }, input.now,
        )
      }
    }
    const plannedTrades = input.plan.decisions.filter((d) => d.status === 'planned').length
    const status: 'planned' | 'skipped' = plannedTrades === 0 ? 'skipped' : 'planned'
    await tx.execute({
      sql: `UPDATE paper_agent_runs SET status = ?, raw_response = ?, market_view = ?, review = ?,
            decisions_json = ?, usage_json = ?, completed_at = ? WHERE id = ?`,
      args: [
        status, input.rawResponse, input.plan.marketView, input.plan.review,
        JSON.stringify(input.plan.decisions.map((d) => ({
          symbol: d.symbolCode, action: d.action, conviction: d.conviction,
          status: d.status, reason: d.statusReason, qty: d.plannedQty, price: d.plannedPriceCents,
        }))),
        input.usageJson, input.now, input.runId,
      ],
    })
    await insertAgentEvent(
      tx, input.runId, null, 'planned',
      `盘中计划完成：${inserted} 条决策，${plannedTrades} 条待执行`,
      { warnings: input.plan.warnings, slot: input.slot }, input.now,
    )
    await tx.commit()
    return { inserted, plannedTrades, status }
  } catch (err) {
    await tx.rollback().catch(() => {})
    throw err
  }
}

interface IntradayDecisionRow {
  id: string
  runId: string
  symbolCode: string
  action: AgentAction
  conviction: number
  plannedQty: number
  plannedPriceCents: number | null
  stopPriceCents: number | null
  positionQtyBefore: number
}

interface IntradayExecResult {
  pending: number
  executed: number
  blocked: number
  skippedDecisions: number
  errors: number
}

async function tripLedgerKillSwitch(
  accountId: string,
  message: string,
  now: string,
  orderId: string | null = null,
): Promise<void> {
  await setPaperKillSwitch({ accountId, reason: 'LEDGER_MISMATCH', now })
  await recordPaperRiskEvent(await getDb(), {
    accountId,
    rule: 'ledger_state',
    severity: 'block',
    action: 'kill_switch',
    message,
    dataQuality: 'fail',
    orderId,
    createdAt: now,
  })
}

async function finalizeIntradayRun(db: AgentConn, runId: string): Promise<void> {
  const r = await db.execute({
    sql: `SELECT
            SUM(CASE WHEN action IN ('buy','add','reduce','exit') THEN 1 ELSE 0 END) AS total,
            SUM(CASE WHEN status = 'executed' THEN 1 ELSE 0 END) AS done,
            SUM(CASE WHEN status IN ('skipped','rejected') THEN 1 ELSE 0 END) AS missed
          FROM paper_agent_decisions WHERE run_id = ?`,
    args: [runId],
  })
  const row = r.rows[0] ?? {}
  const status = deriveAgentRunStatus(num(row.total), num(row.done), num(row.missed))
  await db.execute({
    sql: `UPDATE paper_agent_runs SET status = ? WHERE id = ? AND status IN ('planned','partial')`,
    args: [status, runId],
  })
}

/**
 * 逐条执行已规划的盘中决策：按当下新鲜快照价（含滑点）立即成交，委托与成交同一事务落库。
 * 每条决策独立判定，跳过/拒绝只影响本条，最终运行状态由 finalizeIntradayRun 收口。
 */
async function executeIntradayDecisions(input: {
  account: PaperAccountRow
  policy: PaperPolicy
  tradeDate: string
  slot: string
  runId: string
  now: string
}): Promise<IntradayExecResult> {
  const db = await getDb()
  const nowMs = Date.parse(input.now)
  const rowsR = await db.execute({
    sql: `SELECT id, run_id, symbol_code, action, conviction, planned_qty, planned_price_cents,
                 stop_price_cents, position_qty_before
          FROM paper_agent_decisions
          WHERE run_id = ? AND status = 'planned' AND order_id IS NULL
            AND action IN ('buy','add','reduce','exit')
          ORDER BY seq ASC`,
    args: [input.runId],
  })
  const result: IntradayExecResult = {
    pending: rowsR.rows.length,
    executed: 0,
    blocked: 0,
    skippedDecisions: 0,
    errors: 0,
  }
  if (!rowsR.rows.length) return result
  const clock = shanghaiClock(new Date(nowMs))
  const tradeTime = `${pad2(Math.floor(clock.minutes / 60))}:${pad2(clock.minutes % 60)}`
  const snapshotId = `asnap-${input.runId}`

  for (const row of rowsR.rows) {
    const decision: IntradayDecisionRow = {
      id: str(row.id),
      runId: str(row.run_id),
      symbolCode: str(row.symbol_code),
      action: str(row.action) as AgentAction,
      conviction: num(row.conviction),
      plannedQty: num(row.planned_qty),
      plannedPriceCents: row.planned_price_cents == null ? null : num(row.planned_price_cents),
      stopPriceCents: row.stop_price_cents == null ? null : num(row.stop_price_cents),
      positionQtyBefore: num(row.position_qty_before),
    }
    const isBuy = decision.action === 'buy' || decision.action === 'add'
    const side: PaperSide = isBuy ? 'buy' : 'sell'

    // 上一次运行可能已下单但没来得及回写决策；按幂等键找回，避免重复成交。
    const existingOrderR = await db.execute({
      sql: 'SELECT id, status FROM paper_orders WHERE account_id = ? AND client_request_id = ?',
      args: [input.account.id, `agent:${decision.id}`],
    })
    if (existingOrderR.rows.length) {
      const orderId = str(existingOrderR.rows[0].id)
      const orderStatus = str(existingOrderR.rows[0].status)
      if (orderStatus === 'filled') {
        await markDecisionExecuted(db, decision.id, orderId, input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'order_found',
          '已存在成交委托，补记执行状态', { orderId, orderStatus }, input.now)
        result.executed += 1
      } else {
        await markDecisionSkipped(db, decision.id, `ORDER_${orderStatus.toUpperCase()}`, input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'skipped',
          `已有委托处于 ${orderStatus}，不再重复下单`, { orderId, orderStatus }, input.now)
        result.skippedDecisions += 1
      }
      continue
    }

    const symbolContext = await loadPaperSymbolContext(decision.symbolCode, input.tradeDate)
    if (!symbolContext.meta || symbolContext.meta.delistDate || symbolContext.meta.isSt || symbolContext.status?.isSt) {
      await markDecisionSkipped(db, decision.id, 'DATA_BLOCKED', input.now)
      await insertAgentEvent(db, decision.runId, decision.id, 'skipped', 'ST/退市/缺元数据，未执行', {}, input.now)
      result.skippedDecisions += 1
      continue
    }
    if (symbolContext.status?.isSuspended) {
      await markDecisionSkipped(db, decision.id, 'SUSPENDED', input.now)
      await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '停牌，未执行', {}, input.now)
      result.skippedDecisions += 1
      continue
    }
    const meta = symbolContext.meta
    const board = meta.board

    const quoteRows = await loadLatestRealtimeQuoteRows([decision.symbolCode])
    const rawQuote = quoteRows[decision.symbolCode]
    const quote = freshQuote(rawQuote, input.tradeDate, nowMs)
    if (!quote) {
      await markDecisionSkipped(db, decision.id, rawQuote ? 'STALE_QUOTE' : 'NO_QUOTE', input.now)
      await insertAgentEvent(db, decision.runId, decision.id, 'skipped',
        rawQuote ? '盘中快照过期，未成交' : '缺少盘中快照，未成交', {}, input.now)
      result.skippedDecisions += 1
      continue
    }

    // 当日涨跌停价：当日行优先；无涨跌幅限制的品种（如货币 ETF 部分时段）用无界；再退回昨收推算。
    const { market } = await loadPaperMarketInputs(decision.symbolCode, input.tradeDate)
    let limitUpCents: number
    let limitDownCents: number
    const limit = market.limit
    if (limit && limit.tradeDate === input.tradeDate
      && limit.limitUpCents > 0 && limit.limitDownCents > 0 && limit.limitUpCents >= limit.limitDownCents) {
      limitUpCents = limit.limitUpCents
      limitDownCents = limit.limitDownCents
    } else if (meta.noPriceLimit) {
      limitUpCents = Number.MAX_SAFE_INTEGER
      limitDownCents = 1
    } else if (symbolContext.lastCloseCents && symbolContext.lastCloseCents > 0) {
      const theo = theoreticalLimitPrices(
        symbolContext.lastCloseCents, board,
        Boolean(meta.isSt || symbolContext.status?.isSt), meta.limitPctBp,
      )
      limitUpCents = theo.limitUpCents
      limitDownCents = theo.limitDownCents
    } else {
      await markDecisionSkipped(db, decision.id, 'MISSING_PRICE', input.now)
      await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '缺少涨跌停价基准，未成交', {}, input.now)
      result.skippedDecisions += 1
      continue
    }

    const priced = resolveTradePrice({
      side,
      openCents: quote.priceCents,
      slippagePpm: input.policy.fees.slippagePpm,
      limitUpCents,
      limitDownCents,
    })
    if (!priced.ok) {
      const reasonCode = (priced as { ok: false; reasonCode: string }).reasonCode
      const text = reasonCode === 'LIMIT_UP' ? '涨停无法买入'
        : reasonCode === 'LIMIT_DOWN' ? '跌停无法卖出' : '未到触发价'
      await markDecisionSkipped(db, decision.id, reasonCode, input.now)
      await insertAgentEvent(db, decision.runId, decision.id, 'skipped', text, {}, input.now)
      result.skippedDecisions += 1
      continue
    }
    const fillPriceCents = (priced as { ok: true; priceCents: number }).priceCents

    const ledger = await loadPaperLedger(input.account.id)
    let qty = decision.plannedQty
    let stopPriceCents = decision.stopPriceCents ?? 0
    if (isBuy) {
      if (!(qty > 0) || sizeBuyQuantity(qty, board) !== qty) {
        await markDecisionSkipped(db, decision.id, 'NO_SIZE', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '计划数量不足一手或不是整手，未成交', {}, input.now)
        result.skippedDecisions += 1
        continue
      }
      if (!(stopPriceCents > 0)) {
        await markDecisionSkipped(db, decision.id, 'MISSING_PRICE', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '缺少止损价，未成交', {}, input.now)
        result.skippedDecisions += 1
        continue
      }
      // 现价已经跌破计划止损价说明买入前提消失，不再追进。
      if (stopPriceCents >= fillPriceCents) {
        await markDecisionSkipped(db, decision.id, 'STOP_HIT', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'skipped',
          `现价 ${(fillPriceCents / 100).toFixed(2)} 已不高于止损价 ${(stopPriceCents / 100).toFixed(2)}，未成交`,
          {}, input.now)
        result.skippedDecisions += 1
        continue
      }
    } else {
      let positions: LedgerPosition[]
      try {
        positions = derivePositions({
          lots: ledger.lots,
          closes: ledger.closes,
          reservations: ledger.reservations,
          tradeDate: input.tradeDate,
        })
      } catch (err) {
        if (err instanceof PaperLedgerError) {
          await tripLedgerKillSwitch(input.account.id, `持仓派生失败: ${err.message}`, input.now)
          await markDecisionSkipped(db, decision.id, 'LEDGER_MISMATCH', input.now)
          await insertAgentEvent(db, decision.runId, decision.id, 'rejected', '账本不一致，账户已停牌核查', {}, input.now)
          result.blocked += 1
          continue
        }
        throw err
      }
      const position = positions.find((p) => p.symbolCode === decision.symbolCode)
      const totalQty = position?.totalQty ?? 0
      const availableQty = position?.availableQty ?? 0
      if (totalQty <= 0) {
        await markDecisionSkipped(db, decision.id, 'NOT_HELD', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '未持有该标的，未成交', {}, input.now)
        result.skippedDecisions += 1
        continue
      }
      if (availableQty <= 0) {
        await markDecisionSkipped(db, decision.id, 'NOT_AVAILABLE_T1', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '可卖数量为 0（T+1 或已冻结）', {}, input.now)
        result.skippedDecisions += 1
        continue
      }
      qty = availableQty
      if (decision.plannedQty > 0) qty = Math.min(qty, decision.plannedQty)
      if (decision.action === 'exit') qty = Math.min(qty, totalQty)
      if (qty <= 0) {
        await markDecisionSkipped(db, decision.id, 'NOT_AVAILABLE_T1', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '可卖数量为 0（T+1 或已冻结）', {}, input.now)
        result.skippedDecisions += 1
        continue
      }
    }

    const fees = calcFees(side, qty, fillPriceCents, quote.priceCents, input.policy.fees, board)
    const maxLossCents = isBuy
      ? Math.max(0, (fillPriceCents - stopPriceCents) * qty + fees.totalFeesCents)
      : 0

    // 硬风控与 08:30 执行走同一个 evaluateRisk；任何一条不通过就跳过本条并留痕。
    const riskState = await getPaperRiskState(input.account.id)
    let snapshot
    try {
      snapshot = await loadPaperRiskSnapshot({ accountId: input.account.id, tradeDate: input.tradeDate })
    } catch (err) {
      if (err instanceof PaperLedgerError || (err instanceof PaperRepoError && err.code === 'DATA_QUALITY')) {
        const message = err instanceof Error ? err.message : String(err)
        await tripLedgerKillSwitch(input.account.id, message, input.now)
        await markDecisionSkipped(db, decision.id, 'LEDGER_MISMATCH', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'rejected', '账本不一致，账户已停牌核查', {}, input.now)
        result.blocked += 1
        continue
      }
      throw err
    }
    const heldQty = snapshot.positions.find((p) => p.symbolCode === decision.symbolCode)?.totalQty ?? 0
    const evaluation = evaluateRisk({
      checkpoint: 'confirm',
      policy: input.policy,
      gate: {
        killSwitch: riskState.killSwitch,
        killReason: riskState.killReason,
        blocksSells: riskState.killReason === 'LEDGER_MISMATCH',
        dataQuality: riskState.dataQuality,
      },
      ledger: {
        navCents: snapshot.navCents,
        cashCents: snapshot.cashCents,
        positions: snapshot.positions,
        dailyOrders: snapshot.dailyOrders,
        dailyNewPositions: snapshot.dailyNewPositions,
        dailyLossBp: snapshot.dailyLossBp,
        drawdownBp: snapshot.drawdownBp,
        missingPriceSymbols: snapshot.missingPriceSymbols,
        pendingBuyCents: snapshot.pendingBuyCents,
      },
      applySleeve: input.account.kind === 'user',
      proposal: {
        symbolCode: decision.symbolCode,
        industryCode: meta.industryCode ?? null,
        side,
        qty,
        priceCents: fillPriceCents,
        grossCents: fees.grossCents,
        feesCents: fees.totalFeesCents,
        stopPriceCents: isBuy ? stopPriceCents : null,
        maxLossCents: isBuy ? maxLossCents : null,
        board,
        lotSize: meta.lotSize || lotRuleFor(board).minQty,
        isNewPosition: isBuy && heldQty === 0,
        confidenceScore: isBuy ? decision.conviction : null,
      },
      market: {
        meta,
        status: symbolContext.status,
        adv20Cents: symbolContext.adv20Cents,
        listedTradingDays: symbolContext.listedTradingDays,
      },
    })
    if (!evaluation.ok) {
      const first = evaluation.violations[0]
      await markDecisionSkipped(db, decision.id, first.reasonCode, input.now, truncate(first.message, 300))
      await insertAgentEvent(db, decision.runId, decision.id, 'rejected',
        `风控拒绝：${truncate(first.message, 120)}`,
        {
          reasonCode: first.reasonCode,
          violations: evaluation.violations.map((v) => ({ rule: v.rule, reasonCode: v.reasonCode })),
        }, input.now)
      result.blocked += 1
      continue
    }

    const orderId = `ord-${crypto.randomUUID()}`
    const fillId = `fill-${orderId}`
    const requestKey = `agent:${decision.id}`
    const requestHash = paperRequestHash({ decisionId: decision.id, side, qty, tradeDate: input.tradeDate })

    let lotCloses: LedgerLotClose[] = []
    if (!isBuy) {
      try {
        lotCloses = allocateSellToLots({
          accountId: input.account.id,
          symbolCode: decision.symbolCode,
          sellQty: qty,
          grossProceedsCents: fees.grossCents,
          tradeDate: input.tradeDate,
          sellFillId: fillId,
          lots: ledger.lots,
          closes: ledger.closes,
          closeIdPrefix: `close-${orderId}`,
          pendingDividendGrossByLot: await loadPendingDividendGrossByLot(input.account.id),
          dividendTax: input.policy.dividendTax,
        })
      } catch (err) {
        if (err instanceof PaperLedgerError) {
          await tripLedgerKillSwitch(input.account.id, err.message, input.now, orderId)
          await markDecisionSkipped(db, decision.id, 'LEDGER_MISMATCH', input.now)
          await insertAgentEvent(db, decision.runId, decision.id, 'rejected', '账本不一致，账户已停牌核查', {}, input.now)
          result.blocked += 1
          continue
        }
        throw err
      }
    }

    const cashEntries: Array<{ id: string; kind: CashEntryKind; amountCents: number; balanceAfterCents: number; memo: string }> = []
    let runningCents = ledger.cashTotalCents
    const addEntry = (kind: CashEntryKind, amountCents: number, memo: string): void => {
      runningCents += amountCents
      if (runningCents < 0) throw new PaperLedgerError('LEDGER_MISMATCH', `结算后现金为负: ${runningCents}`)
      cashEntries.push({ id: `${fillId}:${kind}`, kind, amountCents, balanceAfterCents: runningCents, memo })
    }
    try {
      if (isBuy) {
        addEntry('buy', -fees.grossCents, `买入 ${decision.symbolCode}`)
        addEntry('fee', -(fees.commissionCents + fees.transferFeeCents), '佣金+过户费')
      } else {
        addEntry('sell', fees.grossCents, `卖出 ${decision.symbolCode}`)
        addEntry('fee', -(fees.commissionCents + fees.transferFeeCents), '佣金+过户费')
        if (fees.stampTaxCents > 0) addEntry('tax', -fees.stampTaxCents, '印花税')
        const dividendTaxCents = lotCloses.reduce((sum, c) => sum + c.dividendTaxCents, 0)
        if (dividendTaxCents > 0) addEntry('dividend_tax', -dividendTaxCents, '红利税代扣')
      }
    } catch (err) {
      if (err instanceof PaperLedgerError) {
        await tripLedgerKillSwitch(input.account.id, err.message, input.now, orderId)
        await markDecisionSkipped(db, decision.id, 'LEDGER_MISMATCH', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'rejected', '账本不一致，账户已停牌核查', {}, input.now)
        result.blocked += 1
        continue
      }
      throw err
    }

    const tx = await db.transaction('write')
    try {
      // 先建委托再回写决策：decision.order_id 外键非延迟，先 UPDATE 会触发 FK 失败。
      await tx.execute({
        sql: `INSERT INTO paper_orders
          (id, experiment_id, account_id, card_id, card_version, actor, symbol_code, side, order_type,
           qty, condition_op, trigger_price_cents, status, client_request_id, idempotency_key,
           request_hash, target_trade_date, off_plan_reason, reject_code, reject_detail, is_demo,
           confirmed_at, cutoff_at, settled_at, created_at, updated_at)
          VALUES (?, ?, ?, NULL, NULL, 'user', ?, ?, 'intraday_market', ?, NULL, NULL, 'filled',
           ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
        args: [
          orderId, input.account.experimentId, input.account.id, decision.symbolCode, side, qty,
          requestKey, requestKey, requestHash, input.tradeDate, input.account.isDemo ? 1 : 0,
          input.now, input.now, input.now, input.now, input.now,
        ],
      })
      const guard = await tx.execute({
        sql: `UPDATE paper_agent_decisions SET status = 'executed', status_reason = NULL,
              order_id = ?, updated_at = ? WHERE id = ? AND status = 'planned'`,
        args: [orderId, input.now, decision.id],
      })
      if ((guard.rowsAffected ?? 0) === 0) {
        await tx.rollback()
        result.skippedDecisions += 1
        continue
      }
      await insertOrderEvent(tx, orderId, 'confirmed', null, 'confirmed', {
        side,
        qty,
        orderType: 'intraday_market',
        priceCents: fillPriceCents,
        quoteTradeTime: quote.tradeTime,
        quoteSourceId: quote.sourceId,
        quoteDelaySeconds: quote.delaySeconds,
        slot: input.slot,
      }, input.now)
      await insertOrderEvent(tx, orderId, 'filled', 'confirmed', 'filled', {
        priceCents: fillPriceCents,
        qty,
        grossCents: fees.grossCents,
        totalFeesCents: fees.totalFeesCents,
        quoteTradeTime: quote.tradeTime,
      }, input.now)
      await tx.execute({
        sql: `INSERT INTO paper_fills
          (id, order_id, experiment_id, account_id, symbol_code, side, qty, price_cents, gross_cents,
           commission_cents, stamp_tax_cents, transfer_fee_cents, slippage_cents, total_fees_cents,
           trade_date, trade_time, settled_at, price_basis, price_source_id, bar_fetched_at, bar_hash,
           snapshot_id, quote_trade_time, quote_source_id, quote_delay_seconds, is_demo, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'intraday_quote', ?, NULL, NULL,
           ?, ?, ?, ?, ?, ?)`,
        args: [
          fillId, orderId, input.account.experimentId, input.account.id, decision.symbolCode, side,
          qty, fillPriceCents, fees.grossCents, fees.commissionCents, fees.stampTaxCents,
          fees.transferFeeCents, fees.slippageCents, fees.totalFeesCents, input.tradeDate, tradeTime,
          input.now, quote.sourceId, snapshotId, quote.tradeTime, quote.sourceId, quote.delaySeconds,
          input.account.isDemo ? 1 : 0, input.now,
        ],
      })
      for (const entry of cashEntries) {
        await tx.execute({
          sql: `INSERT INTO paper_cash_entries
            (id, account_id, kind, amount_cents, balance_after_cents, ref_type, ref_id, order_id,
             fill_id, trade_date, memo, created_at)
            VALUES (?, ?, ?, ?, ?, 'fill', ?, ?, ?, ?, ?, ?)`,
          args: [
            entry.id, input.account.id, entry.kind, entry.amountCents, entry.balanceAfterCents,
            fillId, orderId, fillId, input.tradeDate, entry.memo, input.now,
          ],
        })
      }
      if (isBuy) {
        await tx.execute({
          sql: `INSERT INTO paper_tax_lots
            (id, account_id, symbol_code, open_fill_id, open_date, qty, cost_total_cents, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            `lot-${fillId}`, input.account.id, decision.symbolCode, fillId, input.tradeDate,
            qty, fees.grossCents, input.now,
          ],
        })
      }
      for (const close of lotCloses) {
        await tx.execute({
          sql: `INSERT INTO paper_lot_closes
            (id, sell_fill_id, lot_id, qty, cost_cents, proceeds_cents, realized_pnl_cents,
             holding_days, dividend_tax_cents, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            close.id, close.sellFillId, close.lotId, close.qty, close.costCents,
            close.proceedsCents, close.realizedPnlCents, close.holdingDays,
            close.dividendTaxCents, input.now,
          ],
        })
      }
      await refreshPaperAccountCash(tx, input.account.id)
      await refreshPaperPositions(tx, input.account.id, input.tradeDate)
      await writePaperAudit(tx, {
        actor: 'user',
        action: 'order.intraday_filled',
        entityType: 'paper_order',
        entityId: orderId,
        requestHash,
        cardId: null,
        orderId,
        payload: {
          side,
          qty,
          priceCents: fillPriceCents,
          fillId,
          decisionId: decision.id,
          slot: input.slot,
          quoteTradeTime: quote.tradeTime,
          quoteSourceId: quote.sourceId,
          quoteDelaySeconds: quote.delaySeconds,
        },
        createdAt: input.now,
      })
      await insertAgentEvent(tx, input.runId, decision.id, 'filled',
        `${AGENT_ACTION_LABEL[decision.action]}成交 ${qty} ${isFundBoard(board) ? '份' : '股'} @${(fillPriceCents / 100).toFixed(2)}`,
        {
          orderId,
          fillId,
          priceCents: fillPriceCents,
          quoteTradeTime: quote.tradeTime,
          quoteSourceId: quote.sourceId,
          quoteDelaySeconds: quote.delaySeconds,
          slot: input.slot,
        }, input.now)
      await tx.commit()
      result.executed += 1
    } catch (err) {
      await tx.rollback().catch(() => {})
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof PaperLedgerError) {
        await tripLedgerKillSwitch(input.account.id, message, input.now, orderId)
        await markDecisionSkipped(db, decision.id, 'LEDGER_MISMATCH', input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'rejected', '账本不一致，账户已停牌核查', {}, input.now)
        result.blocked += 1
        continue
      }
      // 单条决策的意外错误不能吞掉同批其余决策；留痕后继续。
      await markDecisionSkipped(db, decision.id, 'EXECUTE_ERROR', input.now, truncate(message, 300))
      await insertAgentEvent(db, decision.runId, decision.id, 'failed',
        '执行异常，已跳过该条决策', { message: truncate(message, 300) }, input.now)
      result.errors += 1
    }
  }
  return result
}

/**
 * 盘中检查点入口（10:00 / 11:00 / 13:30 / 14:30）：
 * 读最新盘中快照与账户 → 模型给出即时决策 → 逐条经 evaluateRisk 后按快照价立即成交。
 */
export async function runPaperIntraday(input: {
  tradeDate?: string
  slot?: string
  experimentId?: string | null
  triggerSource?: 'scheduled' | 'manual' | 'retry'
  now?: string
  allowNetwork?: boolean
}): Promise<PaperIntradayJobResult> {
  let at = input.now ? new Date(input.now) : new Date()
  if (Number.isNaN(at.getTime())) at = new Date()
  const nowMs = at.getTime()
  const now = at.toISOString()
  const clock = shanghaiClock(at)
  const tradeDate = input.tradeDate || clock.date
  const slot = input.slot || ''
  const skip = (reason: string, extra: Partial<PaperIntradayJobResult> = {}): PaperIntradayJobResult => ({
    skipped: true, reason, tradeDate, slot, ...extra, detail: extra.detail ?? {},
  })

  if (!INTRADAY_SLOTS.includes(slot)) return skip('INVALID_SLOT')
  if (tradeDate !== clock.date) return skip('STALE_TRADE_DATE')
  if (!(await isPaperTradingDay(tradeDate))) return skip('NOT_TRADING_DAY')
  const experiment = await getActivePaperExperiment(input.experimentId)
  if (!experiment) return skip('NO_ACTIVE_EXPERIMENT')
  if (!(await hasActivePaperAuthorization(experiment.id))) return skip('NO_AUTHORIZATION')
  await ensurePaperCalendar({ fromDate: tradeDate, allowNetwork: input.allowNetwork ?? process.env.NODE_ENV !== 'test' })
  const barsDate = await addPaperTradingDays(tradeDate, -1)
  if (!(await hasMarketDataForDate(barsDate))) return skip('NO_MARKET_DATA')
  const { policy } = await getPaperExperimentPolicy(experiment.id)
  const accounts = await listPaperAccounts(experiment.id)
  const user = accountOf(accounts, 'user')
  if (!user) return skip('NO_USER_ACCOUNT')
  if (user.status !== 'active') return skip('ACCOUNT_INACTIVE')

  const db = await getDb()
  const runId = `arun-${experiment.id}-${barsDate}-intraday-${slot.replace(':', '')}`
  const existingR = await db.execute({
    sql: 'SELECT status FROM paper_agent_runs WHERE id = ?',
    args: [runId],
  })
  if (existingR.rows.length) {
    const status = str(existingR.rows[0].status)
    if (status === 'planned' || status === 'partial') {
      // 上次规划成功但执行中断：直接续跑剩余决策，不重新问模型。
      const exec = await executeIntradayDecisions({ account: user, policy, tradeDate, slot, runId, now })
      await finalizeIntradayRun(db, runId)
      if (exec.pending === 0) return skip('NO_PLANNED_ORDERS', { runId, detail: { resumed: true } })
      return {
        skipped: false,
        tradeDate,
        slot,
        runId,
        decisions: 0,
        orders: exec.executed,
        warnings: [],
        detail: {
          resumed: true,
          executed: exec.executed,
          blocked: exec.blocked,
          skippedDecisions: exec.skippedDecisions,
          errors: exec.errors,
        },
      }
    }
    if (status === 'executed') return skip('ALREADY_EXECUTED', { runId })
    if (status === 'skipped') return skip('ALREADY_SKIPPED', { runId })
  }
  // 新规划（含失败重试）只在自己的时间窗内发起；窗口已关不再拿过期上下文问模型。
  if (intradaySlotAt(at) !== slot) return skip('SLOT_CLOSED', { runId })

  const config = await getEffectiveLlmConfig()
  await ensurePaperMarketData({ experimentId: experiment.id, tradeDate, mode: 'preopen', now })
  const built = await buildAgentContext({
    experiment, account: user, policy, barsDate, planTradeDate: tradeDate, now,
  })
  const context = built.context
  const quoteRows = await loadLatestRealtimeQuoteRows(context.symbols.map((s) => s.symbolCode))
  const overlay = await overlayIntradayContext({
    context, policy, nav: built.nav, tradeDate, slot, now, nowMs, quoteRows,
  })
  if (context.symbols.length > 0 && overlay.freshQuotes === 0) {
    return skip('STALE_QUOTE', { detail: { warnings: built.runsWarnings } })
  }
  if (!(context.account.navCents > 0)) return skip('NO_NAV')

  const inputJson = JSON.stringify(context)
  const run = await ensureIntradayRun({
    experimentId: experiment.id,
    accountId: user.id,
    runId,
    barsDate,
    tradeDate,
    slot,
    triggerSource: input.triggerSource ?? 'scheduled',
    model: config.model,
    inputJson,
    now,
  })
  if (run.skipped) return skip(run.skipped, { runId })
  if (!config.apiKey) {
    await db.execute({
      sql: `UPDATE paper_agent_runs SET status = 'failed', error_code = 'LLM_NOT_CONFIGURED',
            error_message = '未配置模型 API Key', completed_at = ? WHERE id = ?`,
      args: [now, runId],
    })
    await insertAgentEvent(db, runId, null, 'failed', '未配置模型 API Key', { slot }, now)
    return skip('LLM_NOT_CONFIGURED', { runId })
  }

  const symbols = context.symbols
  let plan: NormalizedAgentPlan | null = null
  let lastError = ''
  let lastRaw = ''
  let usageJson: string | null = null
  let feedback = ''
  let failureCode: AgentPlanFailureCode = 'LLM_INVALID_OUTPUT'
  for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
    const attemptNo = run.attemptStart + i
    let attemptRaw = ''
    let attemptUsage: string | null = null
    try {
      const result = await chatCompletion({
        systemPrompt: systemPrompt(context, { mode: 'intraday', slot }),
        userMessage: buildIntradayUserMessage(context, slot, feedback || undefined),
        temperature: 0.2,
        maxTokens: PLAN_LLM_MAX_TOKENS,
        extra: { response_format: { type: 'json_object' } },
        timeoutMs: PLAN_LLM_TIMEOUT_MS,
      })
      attemptRaw = result.content
      attemptUsage = result.usage ? JSON.stringify(result.usage) : null
      lastRaw = result.content
      usageJson = attemptUsage
      plan = normalizeAgentPlan(parseAgentPlanResponse(result), {
        symbols,
        policy,
        navCents: context.account.navCents,
        marketRiskOff: context.market.gateRiskOff,
        applySleeve: true,
        referencePriceOf: (symbol) => symbol.intradayQuote?.priceCents ?? null,
        missingPriceReason: 'NO_QUOTE',
      })
      await db.execute({
        sql: `INSERT OR IGNORE INTO paper_agent_attempts
          (run_id, attempt_no, raw_response, error_message, usage_json, created_at)
          VALUES (?, ?, ?, NULL, ?, ?)`,
        args: [runId, attemptNo, result.content, usageJson, now],
      })
      break
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      failureCode = classifyAgentPlanFailure(err)
      await db.execute({
        sql: `INSERT OR IGNORE INTO paper_agent_attempts
          (run_id, attempt_no, raw_response, error_message, usage_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
        args: [runId, attemptNo, attemptRaw || null, truncate(lastError, 500), attemptUsage, now],
      })
      await insertAgentEvent(
        db, runId, null, 'attempt_failed',
        AGENT_FAILURE_REASON[failureCode] ?? '模型输出未通过校验',
        { attemptNo, code: failureCode, error: truncate(lastError, 200), slot }, now,
      )
      if (failureCode !== 'LLM_INVALID_OUTPUT') break
      feedback = lastError
    }
  }

  if (!plan) {
    await db.execute({
      sql: `UPDATE paper_agent_runs SET status = 'failed', raw_response = ?, usage_json = ?,
            error_code = ?, error_message = ?, completed_at = ? WHERE id = ?`,
      args: [lastRaw || null, usageJson, failureCode, truncate(lastError, 500), now, runId],
    })
    await insertAgentEvent(
      db, runId, null, 'failed',
      AGENT_FAILURE_REASON[failureCode] ?? '模型输出未通过校验',
      { error: lastError, code: failureCode, slot }, now,
    )
    return {
      skipped: true, reason: failureCode, tradeDate, slot, runId,
      detail: { error: truncate(lastError, 200) },
    }
  }

  let persisted: { inserted: number; plannedTrades: number; status: 'planned' | 'skipped' }
  try {
    persisted = await persistIntradayPlan({
      runId,
      experimentId: experiment.id,
      accountId: user.id,
      barsDate,
      tradeDate,
      slot,
      plan,
      symbols,
      context,
      runsWarnings: built.runsWarnings,
      rawResponse: lastRaw,
      usageJson,
      now,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await db.execute({
      sql: `UPDATE paper_agent_runs SET status = 'failed', error_code = 'PLAN_PERSIST_FAILED',
            error_message = ?, completed_at = ? WHERE id = ?`,
      args: [truncate(message, 500), now, runId],
    })
    await insertAgentEvent(db, runId, null, 'failed', '计划落库失败', { error: truncate(message, 300), slot }, now)
    return {
      skipped: true, reason: 'PLAN_PERSIST_FAILED', tradeDate, slot, runId,
      detail: { error: truncate(message, 200) },
    }
  }

  const noted = plan.decisions.filter((d) => d.status === 'noted').length
  const skippedDecisions = plan.decisions.filter((d) => d.status === 'skipped').length
  if (persisted.plannedTrades === 0) {
    return {
      skipped: false,
      tradeDate,
      slot,
      runId,
      decisions: persisted.inserted,
      orders: 0,
      warnings: plan.warnings,
      detail: {
        marketView: plan.marketView,
        planned: 0,
        noted,
        skippedDecisions,
        executed: 0,
        blocked: 0,
        errors: 0,
        freshQuotes: overlay.freshQuotes,
      },
    }
  }
  const exec = await executeIntradayDecisions({ account: user, policy, tradeDate, slot, runId, now })
  await finalizeIntradayRun(db, runId)
  return {
    skipped: false,
    tradeDate,
    slot,
    runId,
    decisions: persisted.inserted,
    orders: exec.executed,
    warnings: plan.warnings,
    detail: {
      marketView: plan.marketView,
      planned: persisted.plannedTrades,
      noted,
      skippedDecisions: skippedDecisions + exec.skippedDecisions,
      executed: exec.executed,
      blocked: exec.blocked,
      errors: exec.errors,
      freshQuotes: overlay.freshQuotes,
    },
  }
}
