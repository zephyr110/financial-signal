import { getDb } from '../db'
import { dateShanghai } from '../cockpit/format'
import { liveQuoteWins } from '../cockpit/live-price'
import { shanghaiClock } from '../cockpit/market-hours'
import { loadPaperSymbolNames, parseJsonColumn } from './api'
import { isPaperTradingDay } from './calendar'
import { localizeAgentCopy } from './copy'
import { clockMinutesToTime, futureCardWhen, riskBlocking } from './display'
import { ORDER_STATUS, RECON_STATUS } from './labels'
import { derivePositions } from './ledger'
import { computePaperMetrics, PAPER_BENCHMARK_CODE, type PaperMetricsReport } from './metrics'
import {
  DEFAULT_PAPER_POLICY,
  paperPolicyForTier,
  paperRiskTierOfPolicyVersion,
  type PaperRiskTier,
} from './policy'
import {
  getCurrentPaperExperiment,
  getPaperExperimentPolicy,
  getPaperRiskState,
  listPaperAccounts,
  loadLatestClosePrices,
  loadLatestRealtimeQuotes,
  loadPaperLedger,
  type PaperExperimentRow,
} from './repo'
import type { PaperPolicy } from './types'

/**
 * 模拟盘总览：一屏回答「今天要不要动」。
 * 没有实验时仍返回 200 + setupRequired，首次使用不需要先猜一个错误码。
 */

type Row = Record<string, unknown>

function str(value: unknown, fallback = ''): string {
  return value == null ? fallback : String(value)
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function nullableNum(value: unknown): number | null {
  return value == null ? null : num(value)
}

function nullableStr(value: unknown): string | null {
  return value == null ? null : String(value)
}

function clockTime(minutes: number): string {
  return clockMinutesToTime(minutes)
}

/** 证据类 JSON 列：容忍脏值，只保留非空文本。 */
function textList(value: unknown): string[] {
  const parsed = parseJsonColumn<unknown>(value, [])
  if (!Array.isArray(parsed)) return []
  return parsed
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => localizeAgentCopy(item))
}

const DEFAULT_CONFIRM_CUTOFF = '09:15'

/** 展示读实验协议里的确认截止；协议异常时回落到默认时刻。 */
function confirmCutoffAt(protocolJson: string): string {
  const protocol = parseJsonColumn<Record<string, unknown>>(protocolJson, {})
  const rhythm = protocol.dailyRhythm
  const record = typeof rhythm === 'object' && rhythm !== null ? rhythm as Record<string, unknown> : {}
  // 写入方用 cutoff；兼容旧协议里的 confirmCutoff。
  const value = record.cutoff ?? record.confirmCutoff
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : DEFAULT_CONFIRM_CUTOFF
}

function cutoffMinutes(hhmm: string): number {
  const [hours, minutes] = hhmm.split(':').map(Number)
  return hours * 60 + minutes
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

export interface PaperSummaryTodo {
  kind: 'action' | 'warning' | 'info'
  label: string
  detail?: string
}

export type PaperSummaryAction =
  | 'setup'
  | 'start'
  | 'resume'
  | 'wait_settlement'
  | 'hold'
  | 'blocked'

export interface PaperSummaryPosition {
  symbolCode: string
  symbolName: string | null
  totalQty: number
  availableQty: number
  frozenQty: number
  avgCostCents: number
  remainingCostCents: number
  priceCents: number | null
  /** 估值所用收盘日期；为空表示完全没有历史收盘。 */
  priceDate: string | null
  /** 盘中快照的成交时间；按收盘价估值时为空。 */
  priceAt: string | null
  /** 用了早于今天的收盘价（停牌或盘中），市值仍计入但需标注。 */
  stalePrice: boolean
  marketValueCents: number | null
  unrealizedCents: number | null
  unrealizedPct: number | null
  weightPct: number | null
}

export interface PaperSummaryAccount {
  id: string
  kind: 'user' | 'shadow'
  name: string
  status: string
  isDemo: boolean
  initialCashCents: number
  cashCents: number
  frozenCashCents: number
  /** 当前权益（现金 + 冻结 + 持仓市值）；盘中按实时快照，收盘按 nav。 */
  equityCents: number
  /** 相对初始资金的累计回报（bp）；未成交且无净值时为 0。 */
  cumulativeReturnBp: number | null
  positions: PaperSummaryPosition[]
  nav: {
    tradeDate: string
    cashCents: number
    frozenCashCents: number
    marketValueCents: number
    totalEquityCents: number
    dailyReturnBp: number | null
    drawdownBp: number | null
    quality: string
  } | null
  risk: {
    killSwitch: boolean
    killReason: string | null
    killSince: string | null
    dataQuality: string
    missingPriceSince: string | null
    releaseAfterDate: string | null
  }
}

export interface PaperSummaryCard {
  id: string
  tradeDate: string
  symbolCode: string
  symbolName: string | null
  stance: string
  status: string
  thesis: string
  triggerPriceCents: number | null
  stopPriceCents: number | null
  maxPositionPctBp: number
  confidenceScore: number
  expiresAt: string | null
}

export interface PaperSummaryOrder {
  id: string
  cardId: string | null
  symbolCode: string
  symbolName: string | null
  side: string
  qty: number
  status: string
  targetTradeDate: string
  rejectCode: string | null
  confirmedAt: string | null
  createdAt: string
}

export interface PaperSummaryFill {
  id: string
  orderId: string
  symbolCode: string
  symbolName: string | null
  side: string
  qty: number
  priceCents: number
  totalFeesCents: number
  tradeDate: string
  priceBasis: string
}

export interface PaperSummaryAgentFill {
  priceCents: number
  qty: number
  grossCents: number
  totalFeesCents: number
}

export interface PaperSummaryAgentDecision {
  id: string
  decidedForDate: string
  symbolCode: string
  symbolName: string | null
  action: string
  conviction: number
  plannedQty: number | null
  plannedPriceCents: number | null
  stopPriceCents: number | null
  status: string
  statusReason: string | null
  thesis: string
  evidence: string[]
  counterEvidence: string[]
  invalidation: string | null
  /** 已执行的决策带上成交明细；仅记录的决策为 null。 */
  fill: PaperSummaryAgentFill | null
}

export interface PaperSummaryAgent {
  latestRun: {
    barsDate: string
    planTradeDate: string
    runKind: string
    slot: string
    status: string
    marketView: string | null
    createdAt: string
  } | null
  decisions: PaperSummaryAgentDecision[]
}

export interface PaperSummaryReconciliation {
  accountId: string
  kind: 'user' | 'shadow'
  tradeDate: string
  status: string
  mismatchCents: number
  diffs: unknown
  createdAt: string
}

export interface PaperSummaryReview {
  id: string
  kind: 'daily' | 'weekly'
  periodStart: string
  periodEnd: string
  narrative: string | null
  actualNavCents: number | null
  shadowNavCents: number | null
  executionRateBp: number | null
  deviations: unknown
  createdAt: string
}

export interface PaperSummaryExperiment {
  id: string
  name: string
  policyVersion: string
  riskTier: PaperRiskTier
  benchmarkCode: string
  initialCashCents: number
  status: PaperExperimentRow['status']
  startedAt: string | null
  plannedEndAt: string | null
  endedAt: string | null
  pauseReason: string | null
  resetCount: number
  resetOf: string | null
  createdAt: string
}

/** 核心-卫星分账读数：卫星 = 全部持股；核心 = 未投资的现金。 */
export interface PaperSummarySleeve {
  satelliteCapBp: number
  /** 卫星内单票/单行业上限（已取政策与分账中更严的那个）。 */
  singleStockCapBp: number
  industryCapBp: number
  satelliteUsedBp: number
  satelliteCapCents: number
  satelliteUsedCents: number
  coreCashCents: number
  /** 超出卫星上限的百分点（bp）；未超为 0。 */
  overBp: number
}

export interface PaperSummary {
  setupRequired: boolean
  generatedAt: string
  today: {
    tradeDate: string
    isTradingDay: boolean
    now: string
    cutoffAt: string
    action: PaperSummaryAction
    headline: string
    todos: PaperSummaryTodo[]
  }
  experiment: PaperSummaryExperiment | null
  accounts: PaperSummaryAccount[]
  /** 主账户核心-卫星分账；旧政策（paper-v2）为 null。 */
  sleeve: PaperSummarySleeve | null
  /** 代码内置的最新政策版本；重置面板据此提供显式升级。 */
  latestPolicyVersion: string
  nav: {
    latest: PaperSummaryAccount['nav']
    series: Array<{
      tradeDate: string
      totalEquityCents: number
      dailyReturnBp: number | null
      drawdownBp: number | null
      /** 同日基准收盘价；净值行里已存的上证指数快照。 */
      benchmarkCloseCents: number | null
    }>
    /** 影子账户净值序列，即规则引擎基线；没有影子账户时为空。 */
    shadowSeries: Array<{
      tradeDate: string
      totalEquityCents: number
      dailyReturnBp: number | null
      drawdownBp: number | null
    }>
  }
  agent: PaperSummaryAgent
  metrics: PaperMetricsReport | null
  metricsError: string | null
  cards: {
    latestTradeDate: string | null
    pendingToday: number
    pendingFuture: number
    items: PaperSummaryCard[]
  }
  orders: {
    recent: PaperSummaryOrder[]
    openCount: number
    counts: Record<string, number>
  }
  fills: { recent: PaperSummaryFill[]; todayCount: number }
  reconciliation: {
    user: PaperSummaryReconciliation | null
    shadow: PaperSummaryReconciliation | null
    allPass: boolean
  }
  reviews: {
    daily: PaperSummaryReview | null
    weekly: PaperSummaryReview | null
  }
}

function mapExperiment(row: PaperExperimentRow): PaperSummaryExperiment {
  return {
    id: row.id,
    name: row.name,
    policyVersion: row.policyVersion,
    riskTier: paperRiskTierOfPolicyVersion(row.policyVersion),
    benchmarkCode: PAPER_BENCHMARK_CODE,
    initialCashCents: row.initialCashCents,
    status: row.status,
    startedAt: row.startedAt,
    plannedEndAt: row.plannedEndAt,
    endedAt: row.endedAt,
    pauseReason: row.pauseReason,
    resetCount: row.resetCount,
    resetOf: row.resetOf,
    createdAt: row.createdAt,
  }
}

/** 重置面板只展示本档位的最新政策；保守档位不应提示「升级」到标准档。 */
function latestPolicyVersionFor(row: PaperExperimentRow | null): string {
  if (!row) return DEFAULT_PAPER_POLICY.version
  return paperPolicyForTier(paperRiskTierOfPolicyVersion(row.policyVersion)).version
}

/** 持仓取价：允许更新的盘中快照覆盖日线，判定与持仓/自选共用 liveQuoteWins。 */
export function resolvePaperMark(input: {
  bar: { priceCents: number; tradeDate: string; fetchedAt: string } | null
  quote: { priceCents: number; tradeTime: string } | null
  today: string
  live: boolean
}): { priceCents: number; priceDate: string; priceAt?: string } | null {
  const { bar, quote, today, live } = input
  if (live && quote && liveQuoteWins(bar ?? undefined, quote, today)) {
    return { priceCents: quote.priceCents, priceDate: dateShanghai(quote.tradeTime), priceAt: quote.tradeTime }
  }
  return bar ? { priceCents: bar.priceCents, priceDate: bar.tradeDate } : null
}

async function loadAccounts(experimentId: string, today: string, live: boolean): Promise<{
  accounts: PaperSummaryAccount[]
  user: PaperSummaryAccount | null
  shadow: PaperSummaryAccount | null
}> {
  const rows = await listPaperAccounts(experimentId)
  const db = await getDb()
  const loaded = await Promise.all(rows.map(async (account) => {
    const [ledger, risk, navR] = await Promise.all([
      loadPaperLedger(account.id),
      getPaperRiskState(account.id),
      db.execute({
        sql: `SELECT * FROM paper_nav WHERE account_id = ?
              ORDER BY trade_date DESC LIMIT 1`,
        args: [account.id],
      }),
    ])
    const ledgerPositions = derivePositions({
      lots: ledger.lots,
      closes: ledger.closes,
      reservations: ledger.reservations,
      tradeDate: today,
    }).filter((position) => position.totalQty > 0)
    return { account, ledger, risk, navRow: navR.rows[0], ledgerPositions }
  }))

  const symbols = loaded.flatMap((item) => item.ledgerPositions.map((position) => position.symbolCode))
  const [names, marks, quotes] = await Promise.all([
    loadPaperSymbolNames(symbols),
    loadLatestClosePrices(symbols, today),
    live
      ? loadLatestRealtimeQuotes(symbols)
      : Promise.resolve({} as Record<string, { priceCents: number; tradeTime: string }>),
  ])

  const accounts: PaperSummaryAccount[] = loaded.map(({ account, ledger, risk, navRow, ledgerPositions }) => {
    const positions: PaperSummaryPosition[] = ledgerPositions.map((position) => {
      const mark = resolvePaperMark({
        bar: marks[position.symbolCode] ?? null,
        quote: quotes[position.symbolCode] ?? null,
        today,
        live,
      })
      const marketValueCents = mark ? mark.priceCents * position.totalQty : null
      const unrealizedCents = marketValueCents == null ? null : marketValueCents - position.remainingCostCents
      return {
        symbolCode: position.symbolCode,
        symbolName: names[position.symbolCode] ?? null,
        totalQty: position.totalQty,
        availableQty: position.availableQty,
        frozenQty: position.frozenQty,
        avgCostCents: position.avgCostCents,
        remainingCostCents: position.remainingCostCents,
        priceCents: mark?.priceCents ?? null,
        priceDate: mark?.priceDate ?? null,
        priceAt: mark?.priceAt ?? null,
        // 用早于今天的收盘估值说明停牌或行情未入库，市值仍按该价计入
        stalePrice: Boolean(mark && mark.priceDate !== today),
        marketValueCents,
        unrealizedCents,
        unrealizedPct: unrealizedCents != null && position.remainingCostCents > 0
          ? round2((unrealizedCents / position.remainingCostCents) * 100)
          : null,
        weightPct: null,
      }
    })
    positions.sort((a, b) => (b.marketValueCents ?? 0) - (a.marketValueCents ?? 0))
    const marketValueTotal = positions.reduce((sum, position) => sum + (position.marketValueCents ?? 0), 0)
    // 盘中快照改变持仓市值，历史 nav 行的权益不再成立；收盘口径仍以 nav 为准
    const equityCents = live
      ? account.cashCents + ledger.frozenCashCents + marketValueTotal
      : navRow
        ? num(navRow.total_equity_cents)
        : ledger.cashTotalCents + marketValueTotal
    for (const position of positions) {
      position.weightPct = equityCents > 0 && position.marketValueCents != null
        ? round2((position.marketValueCents / equityCents) * 100)
        : null
    }
    return {
      id: account.id,
      kind: account.kind,
      name: account.name,
      status: account.status,
      isDemo: account.isDemo,
      initialCashCents: account.initialCashCents,
      cashCents: account.cashCents,
      frozenCashCents: ledger.frozenCashCents,
      equityCents,
      cumulativeReturnBp: account.initialCashCents > 0
        ? Math.round(((equityCents - account.initialCashCents) * 10_000) / account.initialCashCents)
        : null,
      positions,
      nav: navRow
        ? {
            tradeDate: str(navRow.trade_date),
            cashCents: num(navRow.cash_cents),
            frozenCashCents: num(navRow.frozen_cash_cents),
            marketValueCents: num(navRow.market_value_cents),
            totalEquityCents: num(navRow.total_equity_cents),
            dailyReturnBp: nullableNum(navRow.daily_return_bp),
            drawdownBp: nullableNum(navRow.drawdown_bp),
            quality: str(navRow.quality),
          }
        : null,
      risk: {
        killSwitch: risk.killSwitch,
        killReason: risk.killReason,
        killSince: risk.killSince,
        dataQuality: risk.dataQuality,
        missingPriceSince: risk.missingPriceSince,
        releaseAfterDate: risk.releaseAfterDate,
      },
    }
  })
  return {
    accounts,
    user: accounts.find((a) => a.kind === 'user') ?? null,
    shadow: accounts.find((a) => a.kind === 'shadow') ?? null,
  }
}

async function loadNavSeries(accountId: string): Promise<PaperSummary['nav']['series']> {
  const db = await getDb()
  // 覆盖整个 250 日计划的净值曲线，走势图与逐日表共用这一份数据。
  const r = await db.execute({
    // 读时再用上证指数行情兜底：旧快照（H00300 或空 close）不必等迁移也能画出基准线。
    // 取 <= 当日最近收盘，与运行时 benchmarkReturn 同口径（缺行情日沿用上一交易日）。
    sql: `SELECT n.trade_date, n.total_equity_cents, n.daily_return_bp, n.drawdown_bp, n.benchmark_json,
                 (SELECT m.close FROM market_bars m
                  WHERE m.code = ? AND m.adjust_type = 'raw' AND m.trade_date <= n.trade_date
                  ORDER BY m.trade_date DESC LIMIT 1) AS market_close
          FROM paper_nav n WHERE n.account_id = ? ORDER BY n.trade_date DESC LIMIT 260`,
    args: [PAPER_BENCHMARK_CODE, accountId],
  })
  return r.rows.map((row) => {
    const benchmark = parseJsonColumn<Record<string, unknown>>(row.benchmark_json, {})
    const storedClose = nullableNum(benchmark.closeCents)
    const marketClose = nullableNum(row.market_close)
    return {
      tradeDate: str(row.trade_date),
      totalEquityCents: num(row.total_equity_cents),
      dailyReturnBp: nullableNum(row.daily_return_bp),
      drawdownBp: nullableNum(row.drawdown_bp),
      benchmarkCloseCents: storedClose ?? (marketClose != null ? Math.round(marketClose * 100) : null),
    }
  }).reverse()
}

async function loadCards(experimentId: string, today: string): Promise<PaperSummary['cards']> {
  const db = await getDb()
  const latestR = await db.execute({
    sql: `SELECT MAX(trade_date) AS d FROM paper_decision_cards
          WHERE experiment_id = ? AND id NOT LIKE 'acard-%'`,
    args: [experimentId],
  })
  const latestTradeDate = nullableStr(latestR.rows[0]?.d)

  const cardSelect = `SELECT c.*, m.name AS symbol_name
            FROM paper_decision_cards c
            LEFT JOIN paper_symbol_meta m ON m.symbol_code = c.symbol_code
              AND m.valid_from = (
                SELECT MAX(m2.valid_from) FROM paper_symbol_meta m2
                WHERE m2.symbol_code = c.symbol_code
                  AND m2.valid_from <= c.trade_date
                  AND (m2.valid_to IS NULL OR m2.valid_to >= c.trade_date)
              )`
  const mapCard = (row: Row): PaperSummaryCard => ({
    id: str(row.id),
    tradeDate: str(row.trade_date),
    symbolCode: str(row.symbol_code),
    symbolName: nullableStr(row.symbol_name),
    stance: str(row.stance),
    status: str(row.status),
    thesis: str(row.thesis),
    triggerPriceCents: nullableNum(row.trigger_price_cents),
    stopPriceCents: nullableNum(row.stop_price_cents),
    maxPositionPctBp: num(row.max_position_pct_bp),
    confidenceScore: num(row.confidence_score),
    expiresAt: nullableStr(row.expires_at),
  })

  // 待确认卡不受“最新批前 8 张”限制，否则 CTA 的数字可能没有对应按钮。
  const [pendingR, batchR] = await Promise.all([
    db.execute({
      sql: `${cardSelect}
            WHERE c.experiment_id = ? AND c.trade_date >= ?
              AND c.status IN ('active','triggered') AND c.stance = 'candidate'
              AND c.id NOT LIKE 'acard-%'
            ORDER BY c.trade_date, c.confidence_score DESC, c.created_at, c.id`,
      args: [experimentId, today],
    }),
    latestTradeDate
      ? db.execute({
          // 排除已在上方待确认列表里的卡，LIMIT 才能落在真正的“其余”行上。
          sql: `${cardSelect}
                WHERE c.experiment_id = ? AND c.trade_date = ? AND c.id NOT LIKE 'acard-%'
                  AND NOT (c.status IN ('active','triggered') AND c.stance = 'candidate')
                ORDER BY c.confidence_score DESC, c.created_at, c.id
                LIMIT 8`,
          args: [experimentId, latestTradeDate],
        })
      : Promise.resolve(null),
  ])
  const pendingCards = pendingR.rows.map(mapCard)
  let pendingToday = 0
  let pendingFuture = 0
  for (const card of pendingCards) {
    if (card.tradeDate === today) pendingToday += 1
    else if (card.tradeDate > today) pendingFuture += 1
  }
  const others = batchR ? batchR.rows.map(mapCard) : []

  return {
    latestTradeDate,
    pendingToday,
    pendingFuture,
    items: [...pendingCards, ...others],
  }
}

async function loadOrders(accountId: string): Promise<PaperSummary['orders']> {
  const db = await getDb()
  const [recentR, countR] = await Promise.all([
    db.execute({
      sql: `SELECT * FROM paper_orders WHERE account_id = ?
            ORDER BY CASE WHEN status IN ('confirmed','settlement_pending') THEN 0 ELSE 1 END,
                     created_at DESC, id DESC
            LIMIT 8`,
      args: [accountId],
    }),
    db.execute({
      sql: `SELECT status, COUNT(*) AS n FROM paper_orders WHERE account_id = ?
            GROUP BY status`,
      args: [accountId],
    }),
  ])
  const counts: Record<string, number> = {}
  for (const row of countR.rows) counts[str(row.status)] = num(row.n)
  const names = await loadPaperSymbolNames(recentR.rows.map((row) => str(row.symbol_code)))
  return {
    counts,
    openCount: (counts.confirmed ?? 0) + (counts.settlement_pending ?? 0),
    recent: recentR.rows.map((row) => ({
      id: str(row.id),
      cardId: nullableStr(row.card_id),
      symbolCode: str(row.symbol_code),
      symbolName: names[str(row.symbol_code)] ?? null,
      side: str(row.side),
      qty: num(row.qty),
      status: str(row.status),
      targetTradeDate: str(row.target_trade_date),
      rejectCode: nullableStr(row.reject_code),
      confirmedAt: nullableStr(row.confirmed_at),
      createdAt: str(row.created_at),
    })),
  }
}

async function loadFills(accountId: string, today: string): Promise<PaperSummary['fills']> {
  const db = await getDb()
  const [r, countR] = await Promise.all([
    db.execute({
      sql: `SELECT * FROM paper_fills WHERE account_id = ?
            ORDER BY settled_at DESC, id DESC LIMIT 8`,
      args: [accountId],
    }),
    db.execute({
      sql: `SELECT COUNT(*) AS n FROM paper_fills WHERE account_id = ? AND trade_date = ?`,
      args: [accountId, today],
    }),
  ])
  const names = await loadPaperSymbolNames(r.rows.map((row) => str(row.symbol_code)))
  return {
    todayCount: num(countR.rows[0]?.n),
    recent: r.rows.map((row) => ({
      id: str(row.id),
      orderId: str(row.order_id),
      symbolCode: str(row.symbol_code),
      symbolName: names[str(row.symbol_code)] ?? null,
      side: str(row.side),
      qty: num(row.qty),
      priceCents: num(row.price_cents),
      totalFeesCents: num(row.total_fees_cents),
      tradeDate: str(row.trade_date),
      priceBasis: str(row.price_basis),
    })),
  }
}

/** 投资顾问的决策留档：最近一次运行的市场判断 + 逐条决策，已执行的回填成交明细。 */
async function loadAgent(experimentId: string): Promise<PaperSummaryAgent> {
  const db = await getDb()
  const [runR, decisionsR] = await Promise.all([
    db.execute({
      sql: `SELECT bars_date, plan_trade_date, run_kind, slot, status, market_view, created_at
            FROM paper_agent_runs WHERE experiment_id = ?
            ORDER BY created_at DESC, id DESC LIMIT 1`,
      args: [experimentId],
    }),
    db.execute({
      sql: `SELECT id, decided_for_date, symbol_code, symbol_name, action, conviction,
                   planned_qty, planned_price_cents, stop_price_cents, status, status_reason,
                   thesis, evidence_json, counter_evidence_json, invalidation, order_id
            FROM paper_agent_decisions WHERE experiment_id = ?
            ORDER BY decided_for_date DESC, seq ASC, created_at DESC LIMIT 14`,
      args: [experimentId],
    }),
  ])
  const orderIds = decisionsR.rows
    .map((row) => nullableStr(row.order_id))
    .filter((value): value is string => Boolean(value))
  const fillsByOrder = new Map<string, PaperSummaryAgentFill>()
  if (orderIds.length) {
    const fillR = await db.execute({
      sql: `SELECT order_id, price_cents, qty, gross_cents, total_fees_cents
            FROM paper_fills WHERE order_id IN (${orderIds.map(() => '?').join(',')})`,
      args: orderIds,
    })
    for (const row of fillR.rows) {
      fillsByOrder.set(str(row.order_id), {
        priceCents: num(row.price_cents),
        qty: num(row.qty),
        grossCents: num(row.gross_cents),
        totalFeesCents: num(row.total_fees_cents),
      })
    }
  }
  const run = runR.rows[0]
  return {
    latestRun: run
      ? {
          barsDate: str(run.bars_date),
          planTradeDate: str(run.plan_trade_date),
          runKind: str(run.run_kind) || 'close_plan',
          slot: str(run.slot),
          status: str(run.status),
          marketView: localizeAgentCopy(nullableStr(run.market_view)),
          createdAt: str(run.created_at),
        }
      : null,
    decisions: decisionsR.rows.map((row) => ({
      id: str(row.id),
      decidedForDate: str(row.decided_for_date),
      symbolCode: str(row.symbol_code),
      symbolName: nullableStr(row.symbol_name),
      action: str(row.action),
      conviction: num(row.conviction),
      plannedQty: nullableNum(row.planned_qty),
      plannedPriceCents: nullableNum(row.planned_price_cents),
      stopPriceCents: nullableNum(row.stop_price_cents),
      status: str(row.status),
      statusReason: localizeAgentCopy(nullableStr(row.status_reason)),
      thesis: localizeAgentCopy(str(row.thesis)),
      evidence: textList(row.evidence_json),
      counterEvidence: textList(row.counter_evidence_json),
      invalidation: localizeAgentCopy(nullableStr(row.invalidation)),
      fill: fillsByOrder.get(nullableStr(row.order_id) ?? '') ?? null,
    })),
  }
}

async function loadReconciliations(accounts: PaperSummaryAccount[]): Promise<PaperSummary['reconciliation']> {
  const db = await getDb()
  const latest = new Map<string, PaperSummaryReconciliation>()
  for (const account of accounts) {
    const r = await db.execute({
      sql: `SELECT * FROM paper_reconciliations WHERE account_id = ?
            ORDER BY trade_date DESC LIMIT 1`,
      args: [account.id],
    })
    const row = r.rows[0]
    if (!row) continue
    latest.set(account.id, {
      accountId: account.id,
      kind: account.kind,
      tradeDate: str(row.trade_date),
      status: str(row.status),
      mismatchCents: num(row.mismatch_cents),
      diffs: parseJsonColumn(row.diffs_json, []),
      createdAt: str(row.created_at),
    })
  }
  const user = accounts.find((a) => a.kind === 'user')
  const shadow = accounts.find((a) => a.kind === 'shadow')
  const records = [user, shadow]
    .map((a) => (a ? latest.get(a.id) ?? null : null))
    .filter((r): r is PaperSummaryReconciliation => r !== null)
  return {
    user: user ? latest.get(user.id) ?? null : null,
    shadow: shadow ? latest.get(shadow.id) ?? null : null,
    allPass: records.length > 0 && records.every((r) => r.status === 'pass'),
  }
}

async function loadReviews(experimentId: string): Promise<PaperSummary['reviews']> {
  const db = await getDb()
  const r = await db.execute({
    sql: `SELECT * FROM paper_reviews WHERE experiment_id = ?
          ORDER BY period_end DESC, created_at DESC LIMIT 8`,
    args: [experimentId],
  })
  const map = (row: Row): PaperSummaryReview => ({
    id: str(row.id),
    kind: str(row.kind) === 'weekly' ? 'weekly' : 'daily',
    periodStart: str(row.period_start),
    periodEnd: str(row.period_end),
    narrative: nullableStr(row.narrative),
    actualNavCents: nullableNum(row.actual_nav_cents),
    shadowNavCents: nullableNum(row.shadow_nav_cents),
    executionRateBp: nullableNum(row.execution_rate_bp),
    deviations: parseJsonColumn(row.deviations_json, []),
    createdAt: str(row.created_at),
  })
  const reviews = r.rows.map(map)
  return {
    daily: reviews.find((x) => x.kind === 'daily') ?? null,
    weekly: reviews.find((x) => x.kind === 'weekly') ?? null,
  }
}

function buildTodos(input: {
  experiment: PaperExperimentRow
  accounts: PaperSummaryAccount[]
  today: string
  cutoffAt: string
  isTradingDay: boolean
  beforeCutoff: boolean
  cards: PaperSummary['cards']
  orders: PaperSummary['orders']
  fills: PaperSummary['fills']
  reconciliation: PaperSummary['reconciliation']
}): { action: PaperSummaryAction; headline: string; todos: PaperSummaryTodo[] } {
  const todos: PaperSummaryTodo[] = []
  const user = input.accounts.find((a) => a.kind === 'user') ?? null
  const shadow = input.accounts.find((a) => a.kind === 'shadow') ?? null
  const userBlocked = Boolean(user && riskBlocking(user.risk))
  const shadowBlocked = Boolean(shadow && riskBlocking(shadow.risk))

  if (input.experiment.status === 'planned') {
    todos.push({ kind: 'action', label: '投资顾问尚未启动', detail: '确认授权后开始；按交易日累计有效天数，暂停不会重开计时。' })
    return { action: 'start', headline: '投资顾问还没启动：确认授权后点开始', todos }
  }
  if (input.experiment.status === 'paused') {
    todos.push({
      kind: 'action',
      label: '实验已暂停',
      detail: input.experiment.pauseReason ?? '恢复后继续沿用原计时。',
    })
    return { action: 'resume', headline: '实验已暂停，今天不产生新决策', todos }
  }

  // 主账户风控决定今天能不能产生新决策；影子异常只影响它自己的自动执行。
  if (userBlocked) {
    todos.push({
      kind: 'warning',
      label: '主账户风控停牌或数据质量失败',
      detail: user?.risk.killReason
        ?? user?.risk.missingPriceSince
        ?? '先修复数据或风控问题；主账户确认会被拒绝，候选卡在盘前复核时作废。',
    })
  } else if (shadowBlocked) {
    todos.push({
      kind: 'warning',
      label: '影子账户风控异常',
      detail: '只影响影子账户的自动执行，主账户仍可按规则确认。',
    })
  }
  if (input.reconciliation.user && input.reconciliation.user.status !== 'pass') {
    todos.push({
      kind: 'warning',
      label: '最近一次对账不平衡',
      detail: `${input.reconciliation.user.tradeDate} 主账户对账为 ${RECON_STATUS[input.reconciliation.user.status] || input.reconciliation.user.status}。`,
    })
  }
  if (input.orders.openCount > 0) {
    todos.push({
      kind: 'info',
      label: `${input.orders.openCount} 笔委托未结束`,
      detail: `确认后的委托等收盘按官方开盘价结算；${input.cutoffAt} 前可撤销${ORDER_STATUS.confirmed}的委托。`,
    })
  }

  if (!input.isTradingDay) {
    todos.push({ kind: 'info', label: '今天休市', detail: '只采集分析新闻与政策，不处理行情和成交。' })
    return { action: 'hold', headline: '今天休市：只看新闻与政策，不用动模拟盘', todos }
  }

  if (userBlocked) {
    return { action: 'blocked', headline: '主账户风控停牌：先修复数据或风控问题，今天不产生新决策', todos }
  }

  // 先收齐所有待办再定结论：任一分支提前 return 都会吞掉后面的成交/候选/数据质量提示。
  const pendingToday = input.cards.pendingToday
  if (pendingToday > 0) {
    todos.push(input.beforeCutoff
      ? {
          kind: 'info',
          label: `今天有 ${pendingToday} 张规则候选卡`,
          detail: `影子账户在 ${input.cutoffAt} 前完成盘前复核并自动转委托；主账户按投资顾问计划执行，无需你确认。`,
        }
      : {
          kind: 'warning',
          label: '今日盘前复核已截止',
          detail: '未转委托的候选卡不会再成交，继续留着只作观察。',
        })
  }
  const futureDates = input.cards.items
    .filter((card) => card.tradeDate > input.today)
    .map((card) => card.tradeDate)
    .sort()
  const futureWhen = futureCardWhen(input.today, futureDates[0] ?? null)
  if (input.cards.pendingFuture > 0) {
    todos.push({
      kind: 'info',
      label: `${futureWhen}有 ${input.cards.pendingFuture} 张候选卡`,
      detail: `影子账户会在 ${input.cutoffAt} 前自动复核并转委托；今天收盘后再看复盘。`,
    })
  }
  if (user?.risk.dataQuality === 'warn') {
    todos.push({ kind: 'warning', label: '数据质量为 warn', detail: '风险规则会在转委托时检查缺失项，必要时自动放弃。' })
  }
  if (input.fills.todayCount > 0) {
    todos.push({
      kind: 'info',
      label: `今天已成交 ${input.fills.todayCount} 笔`,
      detail: '成交价、成交额与费用见下方明细；结算完成后无需再操作。',
    })
  }

  if (pendingToday > 0 && input.beforeCutoff) {
    return {
      action: 'hold',
      headline: `今天有 ${pendingToday} 张候选卡，等待 ${input.cutoffAt} 前的自动复核`,
      todos,
    }
  }
  if (input.orders.openCount > 0) {
    return { action: 'wait_settlement', headline: '今天不用操作：等收盘自动结算', todos }
  }
  // 截止后仍未转委托时，不能落回“没有候选卡”的兜底文案。
  if (pendingToday > 0) {
    return {
      action: 'hold',
      headline: `今日盘前复核已截止：${pendingToday} 张候选卡只作观察`,
      todos,
    }
  }
  if (input.fills.todayCount > 0) {
    return { action: 'hold', headline: '今天不用动：成交已入账', todos }
  }
  if (input.cards.pendingFuture > 0) {
    return {
      action: 'hold',
      headline: `今天不用动：${futureWhen}有 ${input.cards.pendingFuture} 张候选卡`,
      todos,
    }
  }
  if (!todos.length) {
    todos.push({ kind: 'info', label: '收盘后看复盘', detail: '投资顾问已按计划执行；今天没有需要你处理的异常。' })
  }
  return { action: 'hold', headline: '今天不用操作：投资顾问按计划自动执行', todos }
}

/** live 为真时持仓按最新实时快照估值；调用方按部署是否有快照写入决定。 */
export async function buildPaperSummary(input: { now?: string; live?: boolean } = {}): Promise<PaperSummary> {
  const now = input.now ?? new Date().toISOString()
  const clock = shanghaiClock(input.now ? new Date(input.now) : new Date())
  const today = clock.date
  const isTradingDay = await isPaperTradingDay(today)
  const experiment = await getCurrentPaperExperiment()

  if (!experiment) {
    return {
      setupRequired: true,
      generatedAt: now,
      today: {
        tradeDate: today,
        isTradingDay,
        now: clockTime(clock.minutes),
        cutoffAt: DEFAULT_CONFIRM_CUTOFF,
        action: 'setup',
        headline: '还没有进行中的模拟盘实验',
        todos: [{
          kind: 'action',
          label: '先建一个实验',
          detail: '锁定协议、初始资金与基准后开始；之后调整本金需重置开新实验。',
        }],
      },
      experiment: null,
      accounts: [],
      sleeve: null,
      latestPolicyVersion: DEFAULT_PAPER_POLICY.version,
      nav: { latest: null, series: [], shadowSeries: [] },
      agent: { latestRun: null, decisions: [] },
      metrics: null,
      metricsError: null,
      cards: { latestTradeDate: null, pendingToday: 0, pendingFuture: 0, items: [] },
      orders: { recent: [], openCount: 0, counts: {} },
      fills: { recent: [], todayCount: 0 },
      reconciliation: { user: null, shadow: null, allPass: false },
      reviews: { daily: null, weekly: null },
    }
  }

  let metrics: PaperMetricsReport | null = null
  let metricsError: string | null = null
  try {
    metrics = await computePaperMetrics({ experimentId: experiment.id, now })
  } catch (err) {
    metricsError = err instanceof Error ? err.message : '指标计算失败'
  }

  const { accounts, user, shadow } = await loadAccounts(experiment.id, today, input.live === true)
  // 政策哈希异常不应让整页不可用：结算侧会拒绝篡改，这里只决定是否展示分账。
  let policy: PaperPolicy | null = null
  try {
    policy = (await getPaperExperimentPolicy(experiment.id)).policy
  } catch {
    policy = null
  }
  let sleeve: PaperSummarySleeve | null = null
  if (policy?.risk.sleeve && user) {
    const spec = policy.risk.sleeve
    const usedCents = user.positions.reduce((sum, position) => sum + (position.marketValueCents ?? 0), 0)
    const usedBp = user.equityCents > 0 ? Math.round(usedCents * 10_000 / user.equityCents) : 0
    sleeve = {
      satelliteCapBp: spec.satelliteBp,
      singleStockCapBp: Math.min(policy.risk.maxSingleStockBp, spec.singleStockBp),
      industryCapBp: Math.min(policy.risk.maxIndustryBp, spec.industryBp),
      satelliteUsedBp: usedBp,
      satelliteCapCents: Math.floor(user.equityCents * spec.satelliteBp / 10_000),
      satelliteUsedCents: usedCents,
      coreCashCents: Math.max(0, user.equityCents - usedCents),
      overBp: Math.max(0, usedBp - spec.satelliteBp),
    }
  }
  const [navSeries, shadowNavSeries, agent, cards, orders, fills, reconciliation, reviews] = await Promise.all([
    user ? loadNavSeries(user.id) : Promise.resolve([]),
    shadow ? loadNavSeries(shadow.id) : Promise.resolve([]),
    loadAgent(experiment.id),
    loadCards(experiment.id, today),
    user ? loadOrders(user.id) : Promise.resolve({ recent: [], openCount: 0, counts: {} }),
    user ? loadFills(user.id, today) : Promise.resolve({ recent: [], todayCount: 0 }),
    loadReconciliations(accounts),
    loadReviews(experiment.id),
  ])

  const cutoffAt = confirmCutoffAt(experiment.protocolJson)
  const assessment = buildTodos({
    experiment,
    accounts,
    today,
    cutoffAt,
    isTradingDay,
    beforeCutoff: clock.minutes < cutoffMinutes(cutoffAt),
    cards,
    orders,
    fills,
    reconciliation,
  })

  return {
    setupRequired: false,
    generatedAt: now,
    today: {
      tradeDate: today,
      isTradingDay,
      now: clockTime(clock.minutes),
      cutoffAt,
      ...assessment,
    },
    experiment: mapExperiment(experiment),
    accounts,
    sleeve,
    latestPolicyVersion: latestPolicyVersionFor(experiment),
    nav: { latest: user?.nav ?? null, series: navSeries, shadowSeries: shadowNavSeries },
    agent,
    metrics,
    metricsError,
    cards,
    orders,
    fills,
    reconciliation,
    reviews,
  }
}
