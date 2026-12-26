/** 驾驶舱领域类型。金额一律整数分；行情价格是元；日期 YYYY-MM-DD。 */

import type { EvidenceDirection } from './thesis-evidence'

export type SourceTier = 0 | 1 | 2 | 3
export type EvidenceKind = 'fact' | 'inference' | 'counter' | 'conclusion'
export const CONFIDENCE_LABELS = ['低', '中', '高'] as const
export type ConfidenceLabel = (typeof CONFIDENCE_LABELS)[number]
export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'
export type TaskLane = 'core' | 'interactive' | 'background'
export type TaskType =
  | 'news_pipeline'
  | 'market_snapshot'
  | 'daily_brief'
  | 'thesis_review'
  | 'ask'
  | 'weekly_review'
  | 'symbol_deep_dive'
  | 'market_ingest'
  | 'market_backfill'
  | 'akshare_ingest'
  | 'daily_close'
  | 'desk_tick'
  | 'desk_investigation'
  | 'paper_preopen_check'
  | 'paper_cutoff'
  | 'paper_settle'
  | 'paper_position_scan'
  | 'paper_reconcile'
  | 'paper_review_daily'
  | 'paper_cards_next_day'
  | 'paper_review_weekly'
  | 'paper_evaluate_outcomes'
  | 'paper_agent_plan'
  | 'paper_agent_outcomes'
  | 'paper_intraday'
  | 'thesis_audit'
  | 'research_watch_scan'
  | 'db_backup'
  | 'db_restore_drill'
export const THESIS_STATUSES = ['active', 'strengthened', 'weakened', 'broken', 'review_due'] as const
export type ThesisStatus = (typeof THESIS_STATUSES)[number]
export type HealthStatus = 'ok' | 'stale' | 'error' | 'demo' | 'inactive'

export interface SourceRef {
  id: string
  name: string
  tier: SourceTier
  asOf: string
  url?: string
}

export interface EvidenceItem {
  id: string
  kind: EvidenceKind
  label: string
  detail?: string
  value?: string
  source?: SourceRef
}

export interface ConfidenceInputs {
  completeness: number
  freshness: number
  agreement: number
  sourceQuality: number
}

export interface Confidence {
  score: number
  label: ConfidenceLabel
  inputs: ConfidenceInputs
}

export interface MarketIndex {
  code: string
  name: string
  close: number
  changePct: number
  sparkline: number[]
  /** 与 sparkline 一一对应的交易日，旧调用方可以不带。 */
  dates?: string[]
  source: SourceRef
}

export interface Breadth {
  up: number
  flat: number
  down: number
  limitUp: number
  limitDown: number
  /** false 表示本次未取到涨跌停统计；UI 必须显示“—”，不能把缺失画成 0。 */
  limitUpDownAvailable?: boolean
  source: SourceRef
}

export interface Turnover {
  value: number
  /** null 表示前一开市日成交额不可用，不能当成 0% 持平。 */
  changePct: number | null
  source: SourceRef
}

export interface LeveragePoint {
  date: string
  /** 两融余额（亿元）。 */
  value: number
}

export interface LeverageView {
  /** 两融数据日期；交易所 T-1 汇总，晚于当日行情。 */
  asOf: string
  /** 相对最新行情日的交易日差；1 = T-1，null 表示日历不足无法判断。 */
  asOfLag: number | null
  /** 金额单位均为亿元；比例字段为百分数（2.4 = 2.4%）。 */
  totalBalance: number
  financingBalance: number
  securitiesBalance: number
  securitiesSharePct: number | null
  /** 两融余额 / 流通市值。 */
  totalPctOfCirculating: number | null
  /** 融资余额 / 流通市值（东财口径）。 */
  financingPctOfCirculating: number | null
  /** 当前两融余额占流通市值的近 3 年分位（0-100）；样本未覆盖 3 年时为 null。 */
  percentile3y: number | null
  change5d: number | null
  change20d: number | null
  financingBuy: number
  /** 此前 20 个交易日的融资买入均值；不足 20 个交易日为 null。 */
  financingBuy20dAvg: number | null
  financingBuyVs20dAvg: number | null
  /** 融资买入额 / 两市成交额；同日成交额未入库时为 null。 */
  financingBuyRatio: number | null
  series: LeveragePoint[]
  stale: boolean
  source: SourceRef
}

export interface PersonalImpact {
  code: string
  name: string
  headline: string
  detail: string
  thesisStatus?: ThesisStatus
  evidence: EvidenceItem[]
}

export interface DocumentSummary {
  id: string
  title: string
  issuer?: string
  documentNo?: string
  subjectCode?: string
  publishedAt: string
  effectiveAt?: string
  status?: string
  url?: string
  source: SourceRef
}

export interface DataQualityItem {
  id: string
  name: string
  tier: SourceTier
  status: HealthStatus
  asOf?: string
  message?: string
}

export interface TodayPayload {
  tradeDate: string
  issueNo: number
  session: 'post'
  hero: {
    claim: string
    confidence: Confidence
    evidence: EvidenceItem[]
  }
  indices: MarketIndex[]
  breadth: Breadth
  turnover: Turnover
  impacts: PersonalImpact[]
  documents: DocumentSummary[]
  tomorrow: string[]
  dataQuality: DataQualityItem[]
  isDemo: boolean
  generatedAt: string
  /** 可选的模型叙述层；数字、来源与置信度仍以服务端事实包为准。 */
  narrative?: {
    text: string
    model: string
    promptVersion: string
  }
}

export interface WatchlistItem {
  code: string
  name: string
  /** symbols.industry_l1；未入库的代码没有行业，界面归入“未分类”。 */
  industry?: string
  price: number | null
  changePct: number | null
  sparkline: number[]
  note?: string
  thesisStatus?: ThesisStatus
  nextEvent?: string
  source?: SourceRef
  /** 行情日期；盘中快照为当天，回退日线时为收盘交易日。 */
  priceDate?: string
  /** 盘中快照的成交时间（ISO）；回退收盘价时为空。 */
  priceAt?: string
  /** 最近一次自动补库任务的状态；日线已入库时界面不展示（盘中快照可能先到）。 */
  backfill?: 'queued' | 'running' | 'failed'
}

export interface PositionInput {
  code: string
  shares: number
  avgCostCents: number
}

export interface PositionView {
  code: string
  name: string
  shares: number
  avgCost: number
  price: number | null
  marketValue: number
  pnl: number
  pnlPct: number | null
  weight: number
  industry: string
  source?: SourceRef
  /** 计价所用行情日期；缺价时为空。 */
  priceDate?: string
  /** 盘中快照的成交时间（ISO）；按收盘价计价时为空。 */
  priceAt?: string
  /** 行情日期早于全市场最新交易日，市值与盈亏按旧价计算。 */
  stalePrice?: boolean
}

export interface PortfolioRisk {
  level: 'info' | 'warn' | 'critical'
  title: string
  detail: string
}

export interface PortfolioView {
  totalValue: number
  /** 有价持仓的买入均价合计，与总市值同口径；浮动盈亏率的分母。 */
  costBasis: number
  totalPnl: number
  totalPnlPct: number | null
  positions: PositionView[]
  exposure: Array<{ industry: string; weight: number }>
  concentration: number
  risks: PortfolioRisk[]
  isDemo: boolean
}

export interface ThesisEvidenceView {
  id: number
  direction: EvidenceDirection
  summary: string
  sourceDocumentId?: string
  observedAt: string
}

export interface ThesisView {
  id: string
  code: string
  name: string
  title: string
  claim: string
  horizon: string
  status: ThesisStatus
  confidence: ConfidenceLabel
  invalidation: string[]
  supportCount: number
  opposeCount: number
  lastReviewedAt?: string
  evidence: ThesisEvidenceView[]
}

export type ThesisAuditVerdict = 'healthy' | 'weakened' | 'broken' | 'insufficient'

export interface ThesisAuditEvidenceView {
  ref: string
  kind: 'thesis_evidence' | 'news' | 'price' | 'alert'
  label: string
  detail: string
  /** 模型对该证据与论点关系的解释（只对引用到的证据保留）。 */
  note?: string
  observedAt?: string
  refId?: string
  url?: string
}

export interface ThesisAuditSuggestedPatch {
  status?: ThesisStatus
  confidence?: ConfidenceLabel
  reason?: string
}

export interface ThesisAuditView {
  id: string
  thesisId: string
  thesisTitle: string
  thesisCode: string
  verdict: ThesisAuditVerdict
  summary: string
  evidence: ThesisAuditEvidenceView[]
  suggestedPatch: ThesisAuditSuggestedPatch | null
  createdAt: string
  thesisUpdatedAt?: string
  /** 论点在巡检后被编辑过：建议已过期，不能直接采纳。 */
  stale: boolean
  appliedAt?: string
  dismissedAt?: string
  model?: string
}

export type ResearchWatchTrigger = 'news' | 'price' | 'alert'

export interface ResearchWatchHitView {
  id: string
  watchId: string
  triggerKind: ResearchWatchTrigger
  title: string
  detail: string
  refs: Record<string, unknown> | null
  createdAt: string
  notifiedAt?: string
}

export interface ResearchWatchView {
  id: string
  name: string
  codes: string[]
  keywords: string[]
  triggerType: ResearchWatchTrigger
  thresholdPct: number | null
  cooldownMinutes: number
  dailyLimit: number
  enabled: boolean
  createdAt: string
  updatedAt: string
  lastScanAt?: string
  lastHitAt?: string
  recentHits: ResearchWatchHitView[]
}

export interface StockDetail {
  code: string
  name: string
  exchange: string
  industry: string
  price: number | null
  changePct: number | null
  asOf: string
  /** 桌面端盘中快照覆盖价格时的快照来源；未覆盖则价格按日线收盘展示。 */
  priceSource?: SourceRef
  bars: Array<{ date: string; close: number }>
  evidence: EvidenceItem[]
  documents: DocumentSummary[]
  thesis?: ThesisView
  isDemo: boolean
}

export interface SourceHealth {
  id: string
  name: string
  tier: SourceTier
  status: HealthStatus
  lastSuccessAt?: string
  message?: string
}

export interface TaskRecord {
  id: string
  type: TaskType | string
  lane: TaskLane
  status: TaskStatus
  progress: number
  step?: string
  params: Record<string, unknown>
  result: Record<string, unknown> | null
  error: string | null
  createdAt: string
  startedAt?: string
  finishedAt?: string
  attempts: number
  costMicros: number
}

export interface TaskEvent {
  seq: number
  type: string
  payload: Record<string, unknown> | null
  createdAt: string
}

export type NotificationSeverity = 'info' | 'warn' | 'critical'

export interface NotificationRecord {
  id: string
  kind: string
  severity: NotificationSeverity
  title: string
  body?: string
  deepLink?: string
  readAt?: string
  createdAt: string
}

export interface JournalEntry {
  id: number
  entryDate: string
  code?: string
  action: string
  reason: string
  outcomeNote?: string
  createdAt: string
}

export interface FactRef {
  factId: string
  value: number | string
  unit: string
  asOf: string
  sourceId: string
  sourceUrl?: string
  tier: SourceTier
  formula?: string
  inputs?: string[]
}

export interface FactPack {
  tradeDate: string
  asOf: string
  /** 全市场最新交易日；早于它说明这份简报基于过期行情，时效性要降级。 */
  latestMarketDate: string
  indices: MarketIndex[]
  breadth: Breadth
  turnover: Turnover
  stocks: Array<{
    code: string
    name: string
    price: number
    changePct: number
    sparkline: number[]
    source: SourceRef
  }>
  documents: DocumentSummary[]
  positions: PositionInput[]
  theses: Array<{
    id: string
    code: string
    title: string
    status: ThesisStatus
    confidence: ConfidenceLabel
    invalidation: string[]
  }>
  facts: Record<string, FactRef>
  dataQuality: DataQualityItem[]
  isDemo: boolean
}

export interface ValidationIssue {
  code: string
  message: string
  severity: 'warn' | 'fail'
}

export interface ValidationResult {
  ok: boolean
  issues: ValidationIssue[]
}

export interface ApiMeta {
  asOf: string
  sourceHealth: SourceHealth[]
  /** 两融汇总的最近数据日；用于轮询时感知早间更新。 */
  marginAsOf?: string | null
}
