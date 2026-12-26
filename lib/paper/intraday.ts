import crypto from 'crypto'
import { getDb } from '../db'
import { INTRADAY_SLOTS, intradaySlotAt, shanghaiClock } from '../cockpit/market-hours'
import { getEffectiveLlmConfig } from '../llm/config'
import { paperRequestHash } from './api'
import {
  accountOf,
  AGENT_ACTION_LABEL,
  buildAgentContext,
  buildAgentUserMessage,
  deriveAgentRunStatus,
  ensureAgentRun,
  failAgentPlanRun,
  generateAgentPlan,
  insertAgentEvent,
  markDecisionExecuted,
  markDecisionSkipped,
  normalizeAgentPlan,
  parseAgentPlanResponse,
  persistAgentPlan,
  systemPrompt,
  type AgentAction,
  type AgentConn,
  type AgentContextPayload,
  type AgentNav,
  type AgentSymbolSnapshot,
  type NormalizedAgentPlan,
} from './agent'
import { addPaperTradingDays, ensurePaperCalendar, hasMarketDataForDate, isPaperTradingDay } from './calendar'
import {
  allocateSellToLots,
  derivePositions,
  PaperLedgerError,
  type LedgerLotClose,
  type LedgerPosition,
} from './ledger'
import { calcFees, isFundBoard, lotRuleFor, resolveTradePrice, sizeBuyQuantity } from './market'
import { ensurePaperMarketData } from './market-data'
import { floorDiv } from './money'
import { applyPaperFillTx, flagPaperMissingPrice, insertOrderEvent } from './orders'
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
  loadSymbolMetaAndStatusBatch,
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
import { buildFillCashEntries, type PlannedCashEntry } from './settlement'
import type { PaperPolicy, PaperSide } from './types'

/**
 * 投资顾问盘中自动交易：每个检查点在盘中快照价上直接决策并立即成交，
 * 盘后（17:35）制定次日计划、次日 08:30 执行的委托链路保持不变。
 */

export const INTRADAY_PROMPT_VERSION = 'paper-agent-intraday-v1'
/** 快照行情比当前时间早超过 5 分钟即视为过期，不能用来成交。 */
export const MAX_QUOTE_AGE_MS = 5 * 60_000
const MAX_CLOCK_SKEW_MS = 60_000
/** 正常两次 300s 超时会先后收口；超过 15 分钟仍停在 planning 视为进程崩溃遗留，允许接管。 */
const INTRADAY_STALE_PLANNING_MS = 15 * 60_000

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
  // 只用到当日元数据与状态：批量两条查询，别逐标的串行打库。
  const { metaByCode, statusByCode } = await loadSymbolMetaAndStatusBatch(
    context.symbols.map((s) => s.symbolCode), tradeDate,
  )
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
    const meta = metaByCode.get(symbol.symbolCode) ?? null
    const status = statusByCode.get(symbol.symbolCode) ?? null
    if (meta) {
      symbol.name = meta.name
      symbol.board = meta.board
      symbol.industryName = meta.industryName
      symbol.isSt = Boolean(meta.isSt || status?.isSt)
      symbol.delisted = Boolean(meta.delistDate)
      symbol.assetKind = isFundBoard(meta.board) ? 'fund' : 'stock'
    }
    if (status) symbol.isSuspended = Boolean(status.isSuspended)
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

function intradayLead(context: AgentContextPayload, slot: string): string {
  return `现在是 ${context.planTradeDate} ${slot} 盘中检查点，以下是最新盘中快照与账户数据（intradayQuote 为延迟行情），请决定此刻立即执行的交易。`
}

/** 账户与授权是否仍可执行：LLM 调用可能耗时数分钟，期间用户可能已暂停实验或撤销授权。 */
async function checkAccountAccess(
  conn: AgentConn,
  accountId: string,
  experimentId: string,
): Promise<'active' | 'ACCOUNT_INACTIVE' | 'NO_AUTHORIZATION'> {
  const r = await conn.execute({
    sql: `SELECT a.status AS account_status, e.status AS experiment_status
          FROM paper_accounts a JOIN paper_experiments e ON e.id = a.experiment_id
          WHERE a.id = ? AND e.id = ?`,
    args: [accountId, experimentId],
  })
  const row = r.rows[0]
  if (!row || str(row.account_status) !== 'active' || str(row.experiment_status) !== 'active') {
    return 'ACCOUNT_INACTIVE'
  }
  const auth = await conn.execute({
    sql: 'SELECT 1 AS ok FROM paper_authorizations WHERE experiment_id = ? AND revoked_at IS NULL LIMIT 1',
    args: [experimentId],
  })
  return auth.rows.length ? 'active' : 'NO_AUTHORIZATION'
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
  policy: PaperPolicy
  runsWarnings: string[]
  rawResponse: string
  usageJson: string | null
  now: string
}): Promise<{ inserted: number; plannedTrades: number; status: 'planned' | 'skipped' }> {
  const db = await getDb()
  const tx = await db.transaction('write')
  try {
    const result = await persistAgentPlan(tx, {
      runId: input.runId,
      experimentId: input.experimentId,
      accountId: input.accountId,
      planTradeDate: input.tradeDate,
      plan: input.plan,
      symbols: input.symbols,
      policy: input.policy,
      snapshotId: `asnap-${input.runId}`,
      snapshot: {
        asOf: input.now,
        barsDate: input.barsDate,
        sourceManifest: { barsDate: input.barsDate, promptVersion: INTRADAY_PROMPT_VERSION, slot: input.slot },
        quality: { quality: input.context.market.quality, warnings: input.runsWarnings },
        facts: {
          barsDate: input.barsDate,
          planTradeDate: input.tradeDate,
          slot: input.slot,
          promptVersion: INTRADAY_PROMPT_VERSION,
          gate: input.context.market,
          limits: input.context.limits,
          warnings: input.runsWarnings,
        },
      },
      rawResponse: input.rawResponse,
      usageJson: input.usageJson,
      now: input.now,
      withCards: false,
      eventLabel: '盘中计划完成',
      eventExtra: { slot: input.slot },
      decisionEventExtra: { slot: input.slot },
    })
    await tx.commit()
    return result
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

    const access = await checkAccountAccess(db, input.account.id, input.account.experimentId)
    if (access !== 'active') {
      await markDecisionSkipped(db, decision.id, access, input.now)
      await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '账户或授权已失效，未执行', {}, input.now)
      result.skippedDecisions += 1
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

    // 与收盘计划同一缺价闸门：当日有效涨跌停价缺失时不成交，并写入缺价状态拦住后续买入。
    const { market } = await loadPaperMarketInputs(decision.symbolCode, input.tradeDate)
    const limit = market.limit
    if (!limit || limit.tradeDate !== input.tradeDate
      || !(limit.limitUpCents > 0) || !(limit.limitDownCents > 0)
      || limit.limitUpCents < limit.limitDownCents) {
      await flagPaperMissingPrice({
        accountId: input.account.id,
        symbolCode: decision.symbolCode,
        tradeDate: input.tradeDate,
        now: input.now,
        message: `盘中缺少 ${decision.symbolCode} 当日有效涨跌停价，决策按缺价跳过`,
      })
      await markDecisionSkipped(db, decision.id, 'MISSING_PRICE', input.now)
      await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '缺少当日有效涨跌停价，未成交', {}, input.now)
      result.skippedDecisions += 1
      continue
    }
    const limitUpCents = limit.limitUpCents
    const limitDownCents = limit.limitDownCents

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
    // 持仓派生一次供卖出可卖量、持仓估值与风控快照共用。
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
    // 持仓按当下新鲜快照估值；日损/回撤对前一交易日收盘净值计算（当日 paper_nav 要到 16:30 才写）。
    const heldCodes = positions
      .filter((p) => p.totalQty > 0 && p.symbolCode !== decision.symbolCode)
      .map((p) => p.symbolCode)
    const heldQuotes = heldCodes.length ? await loadLatestRealtimeQuoteRows(heldCodes) : {}
    const livePriceOf = (code: string): number | null => (code === decision.symbolCode
      ? quote.priceCents
      : (freshQuote(heldQuotes[code], input.tradeDate, nowMs)?.priceCents ?? null))
    let snapshot
    try {
      snapshot = await loadPaperRiskSnapshot({
        accountId: input.account.id,
        tradeDate: input.tradeDate,
        livePriceOf,
      })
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

    let cashEntries: PlannedCashEntry[]
    try {
      cashEntries = buildFillCashEntries({
        side,
        symbolCode: decision.symbolCode,
        fillId,
        orderId,
        fees,
        cashLedgerBeforeCents: ledger.cashTotalCents,
        dividendTaxCents: lotCloses.reduce((sum, c) => sum + c.dividendTaxCents, 0),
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

    const tx = await db.transaction('write')
    try {
      // LLM 规划与事务之间可能被暂停/撤权：事务内再确认一次，避免写进已停用的账户。
      const txAccess = await checkAccountAccess(tx, input.account.id, input.account.experimentId)
      if (txAccess !== 'active') {
        await tx.rollback()
        await markDecisionSkipped(db, decision.id, txAccess, input.now)
        await insertAgentEvent(db, decision.runId, decision.id, 'skipped', '账户或授权已失效，未执行', {}, input.now)
        result.skippedDecisions += 1
        continue
      }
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
      await applyPaperFillTx(tx, {
        fill: {
          id: fillId,
          orderId,
          experimentId: input.account.experimentId,
          accountId: input.account.id,
          symbolCode: decision.symbolCode,
          side,
          qty,
          priceCents: fillPriceCents,
          grossCents: fees.grossCents,
          commissionCents: fees.commissionCents,
          stampTaxCents: fees.stampTaxCents,
          transferFeeCents: fees.transferFeeCents,
          slippageCents: fees.slippageCents,
          totalFeesCents: fees.totalFeesCents,
          tradeDate: input.tradeDate,
          tradeTime,
          settledAt: input.now,
          priceBasis: 'intraday_quote',
          priceSourceId: quote.sourceId,
          barFetchedAt: null,
          barHash: null,
          snapshotId,
          quoteTradeTime: quote.tradeTime,
          quoteSourceId: quote.sourceId,
          quoteDelaySeconds: quote.delaySeconds,
          isDemo: input.account.isDemo,
          createdAt: input.now,
        },
        cashEntries,
        lot: isBuy
          ? {
              id: `lot-${fillId}`,
              symbolCode: decision.symbolCode,
              openFillId: fillId,
              openDate: input.tradeDate,
              qtyOpened: qty,
              costTotalCents: fees.grossCents,
            }
          : null,
        lotCloses,
      })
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
  const startedRealMs = Date.now()
  let at = input.now ? new Date(input.now) : new Date()
  if (Number.isNaN(at.getTime())) at = new Date()
  const nowMs = at.getTime()
  const now = at.toISOString()
  // 模型调用可能耗时数分钟：以「输入时间 + 实际流逝」为后续时间戳，避免新到的行情被判成未来。
  const currentIso = (): string => new Date(nowMs + Math.max(0, Date.now() - startedRealMs)).toISOString()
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
  const run = await ensureAgentRun({
    runId,
    experimentId: experiment.id,
    accountId: user.id,
    barsDate,
    planTradeDate: tradeDate,
    triggerSource: input.triggerSource ?? 'scheduled',
    model: config.model,
    inputJson,
    now,
    promptVersion: INTRADAY_PROMPT_VERSION,
    runKind: 'intraday',
    slot,
    planningMessage: '开始生成盘中决策',
    planningPayload: { slot },
    eventExtra: { slot },
    planningStaleMs: INTRADAY_STALE_PLANNING_MS,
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
  const generation = await generateAgentPlan({
    runId,
    attemptStart: run.attemptStart,
    now,
    systemPromptText: systemPrompt(context, { mode: 'intraday', slot }),
    userMessage: (feedback) => buildAgentUserMessage(context, intradayLead(context, slot), feedback),
    normalize: (result) => normalizeAgentPlan(parseAgentPlanResponse(result), {
      symbols,
      policy,
      navCents: context.account.navCents,
      marketRiskOff: context.market.gateRiskOff,
      applySleeve: true,
      referencePriceOf: (symbol) => symbol.intradayQuote?.priceCents ?? null,
      missingPriceReason: 'NO_QUOTE',
    }),
    eventExtra: { slot },
  })
  const doneNow = currentIso()

  if (!generation.plan) {
    await failAgentPlanRun(db, { runId, now: doneNow, generation, eventExtra: { slot } })
    return {
      skipped: true, reason: generation.failureCode, tradeDate, slot, runId,
      detail: { error: truncate(generation.lastError, 200) },
    }
  }
  const plan = generation.plan

  // 模型调用可能耗时数分钟：落库前复检账户与授权，期间被暂停/撤权就作废本次计划。
  const access = await checkAccountAccess(db, user.id, experiment.id)
  if (access !== 'active') {
    await db.execute({
      sql: `UPDATE paper_agent_runs SET status = 'failed', error_code = ?,
            error_message = '账户或授权已失效，未执行', completed_at = ? WHERE id = ?`,
      args: [access, doneNow, runId],
    })
    await insertAgentEvent(db, runId, null, 'failed', '账户或授权已失效，未执行', { slot }, doneNow)
    return skip(access, { runId })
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
      policy,
      runsWarnings: built.runsWarnings,
      rawResponse: generation.lastRaw,
      usageJson: generation.usageJson,
      now: doneNow,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await db.execute({
      sql: `UPDATE paper_agent_runs SET status = 'failed', error_code = 'PLAN_PERSIST_FAILED',
            error_message = ?, completed_at = ? WHERE id = ?`,
      args: [truncate(message, 500), doneNow, runId],
    })
    await insertAgentEvent(db, runId, null, 'failed', '计划落库失败', { error: truncate(message, 300), slot }, doneNow)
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
  const exec = await executeIntradayDecisions({ account: user, policy, tradeDate, slot, runId, now: currentIso() })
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
