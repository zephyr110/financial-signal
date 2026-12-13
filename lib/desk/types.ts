import type { SourceHealth } from '../cockpit/types'

export type DeskStance = 'bullish' | 'neutral' | 'bearish'
export type DeskConfidence = 'low' | 'medium' | 'high'
export type DeskSeverity = 'info' | 'watch' | 'important' | 'critical'
export type DeskJudgmentKind = 'market' | 'industry'

export interface DeskEvidence {
  id: string
  kind: string
  label: string
  value?: string
  sourceId?: string
  sourceName?: string
  documentId?: string
  asOf?: string
  freshnessSeconds?: number
}

export interface IndustryDailyView {
  tradeDate: string
  industry: string
  members: number
  upCount: number
  downCount: number
  flatCount: number
  limitUpCount: number
  limitDownCount: number
  avgPct: number
  medianPct: number
  breadth: number
  turnover: number
  turnoverChangePct: number | null
  momentum5d: number | null
  momentum20d: number | null
  leaderCode?: string
  leaderName?: string
  leaderPct?: number
  sourceId: string
  isDemo: boolean
}

export interface JudgmentEvaluation {
  horizonDays: number
  evalDate: string
  hit: boolean
  returnPct: number | null
  benchmarkPct: number | null
}

export interface JudgmentView {
  id: string
  tradeDate: string
  kind: DeskJudgmentKind
  industry?: string
  stance: DeskStance
  confidence: DeskConfidence
  score: number
  headline: string
  summary: string
  drivers: string[]
  risks: string[]
  reviewAt?: string
  status: 'open' | 'expired' | 'superseded'
  version: number
  sourceId?: string
  evidence: DeskEvidence[]
  evaluations: JudgmentEvaluation[]
  computedAt: string
  isDemo: boolean
  /** 与个人的关联：持仓优先于自选 */
  relation?: 'holding' | 'watch'
}

export interface AlertView {
  id: string
  tradeDate: string
  severity: DeskSeverity
  category: string
  industry?: string
  symbolCode?: string
  title: string
  summary: string
  whyNow: string
  evidence: DeskEvidence[]
  judgmentId?: string
  status: 'open' | 'acknowledged' | 'expired'
  triggeredAt: string
  acknowledgedAt?: string
  isDemo: boolean
}

export interface OverseasQuoteView {
  symbol: string
  tradeTime: string
  price: number
  previousClose?: number
  changePct?: number
  sourceId: string
  delayMinutes?: number
  fetchedAt: string
}

export interface RealtimeQuoteView {
  code: string
  name?: string
  price: number
  previousClose?: number
  changePct?: number
  tradeTime: string
  sourceId: string
  /** 抓取时间只用于判断“最近快照”；行情年龄必须按 tradeTime 现算。 */
  fetchedAt: string
}

export interface DeskSnapshot {
  tradeDate: string | null
  asOf: string
  market: JudgmentView | null
  industries: JudgmentView[]
  alerts: AlertView[]
  overseas: OverseasQuoteView[]
  realtime: RealtimeQuoteView[]
  dataQuality: SourceHealth[]
  isDemo: boolean
  generatedAt: string
}

export interface DeskStatus {
  tradeDate: string | null
  hasSnapshot: boolean
  stale: boolean
  staleSeconds: number | null
  openAlerts: number
  judgments: number
  industries: number
  lastComputedAt: string | null
  sourceHealth: SourceHealth[]
  isDemo: boolean
}

export type InvestigationStatus = 'queued' | 'running' | 'succeeded' | 'failed'
export type InvestigationFeedback = 'useful' | 'wrong' | 'incomplete'

export type ResearchPlayTemplate = 'symbol_track' | 'industry_event'

/** 计划由代码确定性生成：问题清单、数据来源与预算都可在执行前核对。 */
export interface ResearchPlayPlan {
  template: ResearchPlayTemplate
  title: string
  symbolCode?: string
  industry?: string
  focus?: string
  questions: string[]
  sources: string[]
  estimate: { maxTurns: number; timeoutSeconds: number; note: string }
}

export interface InvestigationStepView {
  stepNo: number
  kind: string
  tool?: string
  digest: string
  refs: string[]
  ok: boolean
  durationMs?: number
  tokens: number
  createdAt: string
}

export interface InvestigationView {
  id: string
  alertId?: string
  judgmentId?: string
  symbolCode?: string
  industry?: string
  /** 研究任务（Playbook）才有；报警深挖为空。 */
  plan?: ResearchPlayPlan
  approvedAt?: string
  status: InvestigationStatus
  triggerReason: string
  question: string
  progress: number
  stepsUsed: number
  tokensUsed: number
  costMicros: number
  conclusion?: string
  confidence?: DeskConfidence
  evidenceStrength?: 'thin' | 'moderate' | 'strong'
  feedback?: InvestigationFeedback
  errorMessage?: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
  steps: InvestigationStepView[]
}

export interface InvestigationBudget {
  maxSteps: number
  timeoutMs: number
}

export interface DeskRefreshResult {
  tradeDate: string
  industries: number
  judgments: number
  alerts: number
  events: number
  evaluations: number
  overseas: number
  realtime: number
  warnings: string[]
  isDemo: boolean
}
