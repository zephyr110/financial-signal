/**
 * 预警深挖：有界 ReAct + 确定性 supervisor。
 * LLM 只在预算内调用只读工具；结论置信度、证据强度与引用由代码计算。
 */
import crypto from 'crypto'
import { getDb } from '../db'
import { sanitizeErrorMessage } from '../safe-json'
import { chatCompletion } from '../llm/client'
import { getEffectiveLlmConfig, PRICING } from '../llm/config'
import { tryParseToolCall } from '../agent/tool-call'
import { parseToolMarkupCalls, stripToolProtocolFromAnswer } from '../agent/format'
import { todayShanghai } from '../cockpit/format'
import { IMPACT_LABELS, SENTIMENT_LABELS, sourceDisplayName } from '../constants'
import { searchSourceDocuments } from '../search/fts'
import { getOverseasQuotes } from './repo'
import { partitionOverseasQuotes } from './overseas-freshness'
import type {
  DeskConfidence,
  InvestigationBudget,
  InvestigationFeedback,
  InvestigationStatus,
  InvestigationStepView,
  InvestigationView,
  ResearchPlayPlan,
} from './types'

type Row = Record<string, unknown>

export const MANUAL_BUDGET: InvestigationBudget = { maxSteps: 8, timeoutMs: 90_000 }
export const AUTO_BUDGET: InvestigationBudget = { maxSteps: 6, timeoutMs: 45_000 }

const AUTO_MIN_SCORE = 3
const MAX_CONCLUSION_CHARS = 700
const COUNTER_WINDOW_DAYS = 14
const COUNTER_KEYWORDS = ['下滑', '不及预期', '减持', '处罚', '诉讼', '终止', '下调', '亏损', '违约', '风险']

interface EvidenceRef {
  ref: string
  kind: string
  label: string
  value: string
}

interface EvidenceBundle {
  refs: EvidenceRef[]
  digest: string
  lines: string[]
}

interface ToolResult {
  text: string
  refs: EvidenceRef[]
}

function str(value: unknown, fallback = ''): string {
  return value == null ? fallback : String(value)
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function confidenceOf(refs: EvidenceRef[]): DeskConfidence {
  const kinds = new Set(refs.map((ref) => ref.kind)).size
  if (refs.length >= 4 && kinds >= 3) return 'high'
  if (refs.length >= 2) return 'medium'
  return 'low'
}

function strengthOf(refs: EvidenceRef[]): 'thin' | 'moderate' | 'strong' {
  const kinds = new Set(refs.map((ref) => ref.kind)).size
  if (refs.length >= 4 && kinds >= 3) return 'strong'
  if (refs.length >= 2) return 'moderate'
  return 'thin'
}

/** 工具重复返回同一引用时，置信度不能靠重复计数抬高。 */
function dedupeRefs(refs: EvidenceRef[]): EvidenceRef[] {
  const seen = new Set<string>()
  return refs.filter((ref) => {
    if (seen.has(ref.ref)) return false
    seen.add(ref.ref)
    return true
  })
}

/** 触发评分：严重度、类别、证据数量与行业覆盖共同决定是否自动深挖。 */
export function investigationTrigger(alert: {
  severity: string
  category: string
  industry?: string
  evidence?: unknown[]
}): { score: number; reasons: string[] } {
  const reasons: string[] = []
  let score = 0
  if (alert.severity === 'critical') { score += 2; reasons.push('关键级预警') }
  else if (alert.severity === 'important') { score += 1; reasons.push('重要预警') }
  if (['policy', 'announcement', 'market', 'market_breadth', 'industry_move', 'document'].includes(alert.category)) {
    score += 1
    reasons.push('政策/公告/市场级事件')
  }
  if ((alert.evidence?.length || 0) >= 2) { score += 1; reasons.push('多条证据') }
  if (alert.industry) { score += 1; reasons.push('可落到行业') }
  return { score, reasons }
}

export async function collectEvidence(input: {
  alertId?: string
  judgmentId?: string
  industry?: string
  symbolCode?: string
}): Promise<EvidenceBundle> {
  const db = await getDb()
  const refs: EvidenceRef[] = []
  const lines: string[] = []

  if (input.alertId) {
    const res = await db.execute({ sql: 'SELECT * FROM alerts WHERE id = ?', args: [input.alertId] })
    const row = res.rows[0]
    if (row) {
      refs.push({ ref: `alert:${input.alertId}`, kind: 'alert', label: '预警', value: str(row.title) })
      lines.push(`预警：${str(row.title)}｜${str(row.summary)}｜触发原因：${str(row.why_now)}`)
      for (const item of parseJson<Array<{ label?: string; value?: string; id?: string }>>(row.evidence_json, [])) {
        const ref = item.id ? `alert-evidence:${item.id}` : `alert-evidence:${refs.length}`
        refs.push({ ref, kind: 'alert-evidence', label: item.label || '证据', value: item.value || '' })
      }
    }
  }

  if (input.judgmentId) {
    const res = await db.execute({ sql: 'SELECT * FROM judgments WHERE id = ?', args: [input.judgmentId] })
    const row = res.rows[0]
    if (row) {
      refs.push({ ref: `judgment:${input.judgmentId}`, kind: 'judgment', label: '判断', value: str(row.headline) })
      lines.push(`判断：${str(row.headline)}｜${str(row.summary)}`)
    }
  }

  if (input.industry) {
    const res = await db.execute({
      sql: `SELECT * FROM industry_daily WHERE industry = ? ORDER BY trade_date DESC LIMIT 5`,
      args: [input.industry],
    })
    for (const row of res.rows as unknown as Row[]) {
      const ref = `industry:${str(row.industry)}:${str(row.trade_date)}`
      refs.push({
        ref,
        kind: 'industry',
        label: `${str(row.industry)} ${str(row.trade_date)}`,
        value: `涨跌均值 ${num(row.avg_pct)}%，广度 ${num(row.breadth)}%，成交额 ${num(row.amount)}`,
      })
      lines.push(`${str(row.industry)} ${str(row.trade_date)}｜均值 ${num(row.avg_pct)}%｜广度 ${num(row.breadth)}%｜5日动量 ${num(row.momentum_5d)}%`)
    }
  }

  // 没有行业/标的时不做 LIKE '%' 全表扫，否则只会捞到无关的最新文档。
  const filter = input.symbolCode || input.industry
  if (filter) {
    const like = `%${filter}%`
    const docs = await db.execute({
      sql: `SELECT id, title, source_id, published_at, doc_type FROM source_documents
            WHERE (title LIKE ? OR metadata_json LIKE ?)
            ORDER BY published_at DESC LIMIT 6`,
      args: [like, like],
    })
    for (const row of docs.rows as unknown as Row[]) {
      const ref = `doc:${str(row.id)}`
      const source = sourceDisplayName(str(row.source_id))
      refs.push({
        ref,
        kind: 'document',
        label: str(row.title),
        value: `${source} ${str(row.published_at)}`,
      })
      lines.push(`${str(row.published_at)}｜${str(row.title)}｜来源 ${source}`)
    }
  }

  // 个股研究任务需要价格行为与关联新闻；只在有代码时查询，避免无目标全表扫。
  if (input.symbolCode) {
    const bars = await db.execute({
      sql: `SELECT trade_date, close FROM market_bars
            WHERE code = ? AND adjust_type = 'raw' AND close > 0
            ORDER BY trade_date DESC LIMIT 21`,
      args: [input.symbolCode],
    })
    const closes = bars.rows as unknown as Row[]
    if (closes.length >= 2) {
      const latest = num(closes[0].close)
      // N 个交易日的涨跌要 N+1 根收盘价；少一根就少标一个交易日，不能把 4 个间隔写成“近5日”。
      const totalIntervals = Math.min(20, closes.length - 1)
      const totalBase = num(closes[totalIntervals].close)
      const totalPct = totalBase > 0 ? ((latest - totalBase) / totalBase) * 100 : 0
      const fiveDayBase = closes.length > 5 ? num(closes[5].close) : null
      const fiveDayPct = fiveDayBase !== null && fiveDayBase > 0 ? ((latest - fiveDayBase) / fiveDayBase) * 100 : null
      const fiveDayText = fiveDayPct === null ? '' : `｜近 5 个交易日 ${fiveDayPct.toFixed(2)}%`
      const latestDate = str(closes[0].trade_date)
      refs.push({
        ref: `price:${input.symbolCode}:${latestDate}`,
        kind: 'price',
        label: `${input.symbolCode} 行情`,
        value: `${latestDate} 收盘 ${latest}｜近 ${totalIntervals} 个交易日 ${totalPct.toFixed(2)}%${fiveDayText}`,
      })
      lines.push(`行情：${latestDate} 收盘 ${latest}｜近 ${totalIntervals} 个交易日 ${totalPct.toFixed(2)}%${fiveDayText}`)
    } else {
      lines.push('行情：日线不足两条，无法计算阶段涨跌。')
    }

    const news = await db.execute({
      sql: `SELECT n.title, n.published_at, a.sentiment, a.impact_level
            FROM analysis_result a
            JOIN news_archive n ON n.id = a.news_id
            WHERE a.companies LIKE ?
              AND n.published_at >= datetime('now', '-30 days')
            ORDER BY n.published_at DESC LIMIT 8`,
      args: [`%${input.symbolCode}%`],
    })
    for (const row of news.rows as unknown as Row[]) {
      const sentiment = SENTIMENT_LABELS[str(row.sentiment)] || str(row.sentiment) || '—'
      const impact = IMPACT_LABELS[str(row.impact_level)] || str(row.impact_level) || '—'
      refs.push({
        ref: `news:${input.symbolCode}:${str(row.published_at)}:${refs.length}`,
        kind: 'news',
        label: str(row.title),
        value: `${str(row.published_at)}｜情绪 ${sentiment}｜影响 ${impact}`,
      })
      lines.push(`${str(row.published_at)}｜${str(row.title)}｜情绪 ${sentiment}`)
    }
  }

  if (refs.some((ref) => ref.kind === 'industry')) {
    const freshOverseas = partitionOverseasQuotes(await getOverseasQuotes()).fresh
    for (const quote of freshOverseas.slice(0, 4)) {
      const ref = `overseas:${quote.symbol}:${quote.tradeTime}`
      refs.push({
        ref,
        kind: 'overseas',
        label: quote.symbol,
        value: `${quote.changePct ?? '—'}% @ ${quote.tradeTime}`,
      })
      lines.push(`${quote.symbol} ${quote.changePct ?? '—'}%（延迟 ${quote.delayMinutes ?? '?'} 分钟）`)
    }
  }

  return {
    refs,
    digest: lines.join('\n') || '没有检索到可用证据。',
    lines,
  }
}

/**
 * 反方证据：不额外调用模型，在主证据收集后做一次确定性反查。
 * 引用编号只用于去重与内部追溯，digest 与结论里写来源与日期。
 */
export async function collectCounterEvidence(input: {
  industry?: string
  symbolCode?: string
}): Promise<EvidenceBundle> {
  const db = await getDb()
  const refs: EvidenceRef[] = []
  const lines: string[] = []
  const keywordSql = COUNTER_KEYWORDS.map(() => '(d.title LIKE ? OR d.full_text LIKE ?)').join(' OR ')
  const args: unknown[] = COUNTER_KEYWORDS.flatMap((word) => [`%${word}%`, `%${word}%`])
  const filters: string[] = []
  if (input.symbolCode) {
    filters.push("(json_extract(d.metadata_json, '$.code') = ? OR d.metadata_json LIKE ?)")
    args.push(input.symbolCode, `%${input.symbolCode}%`)
  }
  if (input.industry) {
    filters.push('(s.industry_l1 = ? OR d.metadata_json LIKE ? OR d.title LIKE ?)')
    args.push(input.industry, `%${input.industry}%`, `%${input.industry}%`)
  }
  const filterSql = filters.length ? `AND (${filters.join(' OR ')})` : ''
  const docs = await db.execute({
    sql: `SELECT DISTINCT d.id, d.title, d.source_id, d.published_at
          FROM source_documents d
          LEFT JOIN symbols s ON s.code = json_extract(d.metadata_json, '$.code')
          WHERE d.published_at >= datetime('now', ?)
            AND (${keywordSql})
            ${filterSql}
          ORDER BY d.published_at DESC LIMIT 4`,
    args: [`-${COUNTER_WINDOW_DAYS} days`, ...args],
  })
  for (const row of docs.rows as unknown as Row[]) {
    const ref = `doc:${str(row.id)}`
    const source = sourceDisplayName(str(row.source_id))
    refs.push({
      ref,
      kind: 'counter',
      label: `反方：${str(row.title)}`,
      value: `${source} ${str(row.published_at)}`,
    })
    lines.push(`反方文档：${str(row.published_at)}｜${str(row.title)}｜来源 ${source}`)
  }

  let industryHit = 0
  if (input.industry) {
    const res = await db.execute({
      sql: 'SELECT * FROM industry_daily WHERE industry = ? ORDER BY trade_date DESC LIMIT 5',
      args: [input.industry],
    })
    for (const row of res.rows as unknown as Row[]) {
      const weak = num(row.avg_pct) < 0 || num(row.breadth) < 50 || num(row.momentum_5d) < 0
      if (!weak) continue
      industryHit++
      const ref = `industry:${str(row.industry)}:${str(row.trade_date)}`
      refs.push({
        ref,
        kind: 'counter',
        label: `反方行业：${str(row.industry)} ${str(row.trade_date)}`,
        value: `涨跌均值 ${num(row.avg_pct)}%，广度 ${num(row.breadth)}%，5日动量 ${num(row.momentum_5d)}%`,
      })
      lines.push(`反方行业：${str(row.industry)} ${str(row.trade_date)}｜均值 ${num(row.avg_pct)}%｜广度 ${num(row.breadth)}%｜5日动量 ${num(row.momentum_5d)}%`)
    }
  }

  let overseasHit = 0
  if (input.industry) {
    const freshOverseas = partitionOverseasQuotes(await getOverseasQuotes()).fresh
    for (const quote of freshOverseas) {
      if ((quote.changePct ?? 0) >= 0) continue
      overseasHit++
      const ref = `overseas:${quote.symbol}:${quote.tradeTime}`
      refs.push({ ref, kind: 'counter', label: `反方外盘：${quote.symbol}`, value: `${quote.changePct}%` })
      lines.push(`反方外盘：${quote.symbol} ${quote.changePct}%（延迟 ${quote.delayMinutes ?? '?'} 分钟）`)
      if (overseasHit >= 2) break
    }
  }

  const summary = `反方核查：最近 ${COUNTER_WINDOW_DAYS} 天按「${COUNTER_KEYWORDS.join('/')}」检索命中 ${docs.rows.length} 条文档`
    + `；行业弱势 ${industryHit} 条；外盘下跌 ${overseasHit} 条。`
  lines.unshift(summary)
  if (!refs.length) lines.push('未找到反方证据（已核对文档、行业广度与外盘方向），数据缺口仍需在结论中说明。')
  return { refs, digest: lines.join('\n'), lines }
}

async function searchDocuments(args: Record<string, unknown>): Promise<ToolResult> {
  const query = String(args.query || '').trim()
  if (query.length < 2) return { text: 'query 至少 2 个字符', refs: [] }
  const days = Math.max(1, Math.min(30, num(args.days, 14)))
  const db = await getDb()
  const rows = await searchSourceDocuments(db, query, { days, limit: 8 })
  if (!rows.length) return { text: '没有匹配文档。', refs: [] }
  const refs: EvidenceRef[] = []
  const lines = rows.map((row) => {
    const ref = `doc:${str(row.id)}`
    const source = sourceDisplayName(str(row.source_id))
    refs.push({ ref, kind: 'document', label: str(row.title), value: `${source} ${str(row.published_at)}` })
    return `${str(row.published_at)}｜${str(row.title)}｜来源 ${source}`
  })
  return { text: lines.join('\n'), refs }
}

async function industryMetrics(args: Record<string, unknown>): Promise<ToolResult> {
  const industry = String(args.industry || '').trim()
  if (!industry) return { text: 'industry 必填', refs: [] }
  const days = Math.max(1, Math.min(20, num(args.days, 5)))
  const db = await getDb()
  const res = await db.execute({
    sql: `SELECT * FROM industry_daily WHERE industry = ? ORDER BY trade_date DESC LIMIT ?`,
    args: [industry, days],
  })
  if (!res.rows.length) return { text: `没有 ${industry} 的行业聚合数据。`, refs: [] }
  const refs: EvidenceRef[] = []
  const lines = (res.rows as unknown as Row[]).map((row) => {
    const ref = `industry:${str(row.industry)}:${str(row.trade_date)}`
    refs.push({ ref, kind: 'industry', label: `${industry} ${str(row.trade_date)}`, value: `均值 ${num(row.avg_pct)}%` })
    return `${industry} ${str(row.trade_date)}｜均值 ${num(row.avg_pct)}%｜中位 ${num(row.median_pct)}%｜广度 ${num(row.breadth)}%｜成交额 ${num(row.amount)}｜领涨 ${str(row.leader_name)} ${num(row.leader_pct)}%`
  })
  return { text: lines.join('\n'), refs }
}

async function overseasQuotes(): Promise<ToolResult> {
  const quotes = partitionOverseasQuotes(await getOverseasQuotes()).fresh
  if (!quotes.length) return { text: '没有外盘行情（可能未刷新或来源不可用）。', refs: [] }
  const refs: EvidenceRef[] = []
  const lines = quotes.map((quote) => {
    const ref = `overseas:${quote.symbol}:${quote.tradeTime}`
    refs.push({ ref, kind: 'overseas', label: quote.symbol, value: `${quote.changePct ?? '—'}%` })
    return `${quote.symbol} ${quote.changePct ?? '—'}%｜延迟 ${quote.delayMinutes ?? '?'} 分钟`
  })
  return { text: lines.join('\n'), refs }
}

const TOOLS: Record<string, (args: Record<string, unknown>) => Promise<ToolResult>> = {
  search_documents: searchDocuments,
  get_industry_metrics: industryMetrics,
  get_overseas_quotes: overseasQuotes,
}

function buildSystemPrompt(budget: InvestigationBudget, plan?: ResearchPlayPlan | null): string {
  const playRules = plan
    ? `\n本次是结构化研究任务：最终结论必须按研究计划的问题逐条回答（保留编号），每条结论写来源与日期；无法回答的条目写明数据缺口，不得跳过。`
    : ''
  return `你是A股预警深挖分析师。只做事实核查与条件推演，不给交易指令。

预算：最多 ${budget.maxSteps} 次工具调用，最长 ${Math.round(budget.timeoutMs / 1000)} 秒。${playRules}

工具调用协议（需要信息时只输出 JSON；不要输出任何 XML/工具调用标签）：
{"tool":"<工具名>","args":{...}}
可用工具：
- search_documents {query:string, days?:number} 检索公告/政策/新闻文档
- get_industry_metrics {industry:string, days?:number} 行业聚合与领涨股
- get_overseas_quotes {} 最新外盘行情

准则：
- 先核实预警是否成立，再给出可能的影响路径与验证条件
- 初始证据已包含“反方核查”，必须单列反方证据；没有命中时说明已核查的方向与数据缺口，不得静默忽略
- 最终回答用中文 markdown，600 字以内，引用证据时写来源与日期（如「财联社 2026-11-17」），不要输出内部引用编号
- 明确区分已确认事实、推测与数据缺口；不得出现买入/卖出/加仓/目标价等交易指令`
}

function fallbackConclusion(bundle: EvidenceBundle, counter: EvidenceBundle, question: string): string {
  const industryLines = bundle.refs.filter((ref) => ref.kind === 'industry').slice(0, 3)
  const docLines = bundle.refs.filter((ref) => ref.kind === 'document').slice(0, 3)
  const parts = [`针对「${question}」，本次共收集 ${bundle.refs.length} 条可核对证据。`]
  if (docLines.length) parts.push(`相关文档：${docLines.map((ref) => `${ref.label}（${ref.value}）`).join('；')}。`)
  if (industryLines.length) parts.push(`行业信号：${industryLines.map((ref) => `${ref.label}：${ref.value}`).join('；')}。`)
  parts.push(`反方核验：${counter.digest}`)
  parts.push('结论：证据不足以形成高置信判断，建议继续观察后续公告与行业广度变化，待更多同向证据再确认。')
  return parts.join('\n\n')
}

function withCitations(text: string, refs: EvidenceRef[]): string {
  const citations = refs.slice(0, 10).map((ref) => `- ${ref.label}${ref.value ? `｜${ref.value}` : ''}`).join('\n')
  return `${text.trim().slice(0, MAX_CONCLUSION_CHARS)}\n\n证据引用：\n${citations || '- 无可用证据'}`
}

export interface RunInvestigationOptions {
  onProgress?: (progress: number, label: string) => void | Promise<void>
}

export async function runInvestigation(
  investigationId: string,
  opts: RunInvestigationOptions = {},
): Promise<InvestigationView> {
  const db = await getDb()
  const rowRes = await db.execute({ sql: 'SELECT * FROM desk_investigations WHERE id = ?', args: [investigationId] })
  const row = rowRes.rows[0] as Row | undefined
  if (!row) throw new Error('调查不存在')
  const plan = parseJson<ResearchPlayPlan | null>(row.plan_json, null)
  // 计划行只有确认后才允许执行；报警深挖没有计划，不受此门约束。
  if (plan && !str(row.approved_at)) throw new Error('研究计划尚未确认，不能执行')
  if (str(row.status) === 'succeeded') return getInvestigation(investigationId) as Promise<InvestigationView>

  const budget = parseJson<InvestigationBudget>(row.budget_json, MANUAL_BUDGET)
  const startedAt = new Date().toISOString()
  // 失败重试时步骤已存在，必须从现有最大编号继续，否则主键冲突让调查永远无法恢复。
  const stepRes = await db.execute({
    sql: 'SELECT COALESCE(MAX(step_no), 0) AS n FROM desk_investigation_steps WHERE investigation_id = ?',
    args: [investigationId],
  })
  let stepNo = num(stepRes.rows[0]?.n)
  // 失败重试沿用已写步骤：已用轮次计入预算，已花 token 不能在本轮统计里丢失。
  const priorTokensRes = await db.execute({
    sql: 'SELECT COALESCE(SUM(tokens), 0) AS t FROM desk_investigation_steps WHERE investigation_id = ?',
    args: [investigationId],
  })
  const usedTurns = Math.max(0, stepNo - 1)
  const remainingTurns = Math.max(0, budget.maxSteps - usedTurns)
  let tokens = Math.max(num(row.tokens_used), num(priorTokensRes.rows[0]?.t))
  let costMicros = num(row.cost_micros)
  let refs: EvidenceRef[] = []
  let timedOut = false

  const mark = async (progress: number, label: string) => {
    await db.execute({
      sql: "UPDATE desk_investigations SET progress = ?, heartbeat_at = datetime('now') WHERE id = ?",
      args: [Math.max(0, Math.min(100, Math.round(progress))), investigationId],
    })
    await opts.onProgress?.(progress, label)
  }

  const addStep = async (input: {
    kind: string
    tool?: string
    args?: Record<string, unknown>
    digest: string
    refs?: EvidenceRef[]
    ok?: boolean
    durationMs?: number
    stepTokens?: number
  }) => {
    stepNo++
    await db.execute({
      sql: `INSERT INTO desk_investigation_steps
              (investigation_id, step_no, kind, tool, args_json, digest, refs_json, ok, duration_ms, tokens, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        investigationId,
        stepNo,
        input.kind,
        input.tool ?? null,
        input.args ? JSON.stringify(input.args) : null,
        input.digest.slice(0, 1000),
        JSON.stringify((input.refs || []).map((ref) => ref.ref)),
        input.ok === false ? 0 : 1,
        input.durationMs ?? null,
        input.stepTokens ?? 0,
        new Date().toISOString(),
      ],
    })
  }

  await db.execute({
    sql: `UPDATE desk_investigations SET status = 'running', started_at = ?, heartbeat_at = datetime('now') WHERE id = ?`,
    args: [startedAt, investigationId],
  })
  await mark(5, '读取预警与判断')

  try {
    // 行业上下文从预警/判断本身取；研究任务在创建时已把标的写入调查行。
    let industry = str(row.industry)
    let symbolCode = str(row.symbol_code)
    if (str(row.alert_id)) {
      const alert = await db.execute({ sql: 'SELECT industry, symbol_code FROM alerts WHERE id = ?', args: [str(row.alert_id)] })
      if (!industry) industry = str(alert.rows[0]?.industry)
      if (!symbolCode) symbolCode = str(alert.rows[0]?.symbol_code)
    }
    if (!industry && str(row.judgment_id)) {
      const judgment = await db.execute({ sql: 'SELECT industry FROM judgments WHERE id = ?', args: [str(row.judgment_id)] })
      industry = str(judgment.rows[0]?.industry)
    }

    if (plan) {
      await addStep({
        kind: 'plan',
        digest: [
          `研究任务：${plan.title}`,
          '研究问题：',
          ...plan.questions.map((question, index) => `${index + 1}. ${question}`),
          `数据来源：${plan.sources.join('；')}`,
        ].join('\n'),
      })
    }

    const bundle = await collectEvidence({
      alertId: str(row.alert_id) || undefined,
      judgmentId: str(row.judgment_id) || undefined,
      industry: industry || undefined,
      symbolCode: symbolCode || undefined,
    })
    const counter = await collectCounterEvidence({
      industry: industry || undefined,
      symbolCode: symbolCode || undefined,
    })
    refs = bundle.refs
    await addStep({ kind: 'evidence', digest: bundle.digest, refs: bundle.refs })
    await addStep({ kind: 'counter', digest: counter.digest, refs: counter.refs })
    await mark(20, `整理 ${bundle.refs.length} 条证据，反方命中 ${counter.refs.length} 条`)

    const cfg = await getEffectiveLlmConfig()
    let conclusion = ''
    const deadline = Date.now() + budget.timeoutMs

    if (cfg.apiKey && bundle.refs.length > 0) {
      const planBlock = plan
        ? `\n\n研究计划（必须逐条回答）：\n${plan.questions.map((question, index) => `${index + 1}. ${question}`).join('\n')}\n`
        : ''
      const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: buildSystemPrompt(budget, plan) },
        {
          role: 'user',
          content: `深挖问题：${str(row.question)}${planBlock}\n\n初始证据：\n${bundle.digest}\n\n${counter.digest}`,
        },
      ]
      try {
        // 每一轮模型输出（含拒答/未知工具）都计入预算，避免未知工具导致死循环
        for (let turn = 0; turn < remainingTurns; turn++) {
          if (Date.now() > deadline) { timedOut = true; break }
          const result = await chatCompletion({ messages, maxTokens: 1200, temperature: 0.2 })
          const usage = (result.usage || {}) as Record<string, unknown>
          const promptTokens = num(usage.prompt_tokens)
          const completionTokens = num(usage.completion_tokens)
          tokens += promptTokens + completionTokens
          costMicros += promptTokens * PRICING.inputPerMillion + completionTokens * PRICING.outputPerMillion
          const text = (result.content || '').trim()
          if (!text) throw new Error('模型返回空内容')

          const call = tryParseToolCall(text)
          // 与 Agent 循环一致：原生 DSML 块即模型发起的工具调用，解析后执行而不是当结论
          const nativeCalls = call?.tool ? [] : parseToolMarkupCalls(text)
          if (!call?.tool && nativeCalls.length === 0) {
            // 无法解析的协议标记也要剥离，结论不能带着模型内部标记入库/渲染
            conclusion = stripToolProtocolFromAnswer(text)
            break
          }
          const calls = call?.tool ? [call] : nativeCalls
          for (const toolCall of calls) {
            const assistantText = call?.tool
              ? text
              : JSON.stringify({ tool: toolCall.tool, args: toolCall.args || {} })
            const tool = TOOLS[toolCall.tool]
            if (!tool) {
              await addStep({ kind: 'reason', digest: `未知工具 ${toolCall.tool}，已拒绝`, ok: false, stepTokens: promptTokens + completionTokens })
              messages.push({ role: 'assistant', content: assistantText })
              messages.push({ role: 'user', content: `【工具 ${toolCall.tool} 不存在】可用工具：${Object.keys(TOOLS).join(', ')}` })
              continue
            }
            const toolStarted = Date.now()
            let toolResult: ToolResult
            let ok = true
            try {
              toolResult = await tool(toolCall.args || {})
            } catch (err) {
              ok = false
              const message = err instanceof Error ? err.message : String(err)
              // 步骤摘要会进深挖抽屉，错误文本不能带接口地址与请求 ID。
              toolResult = { text: `工具失败：${sanitizeErrorMessage(message)}`, refs: [] }
            }
            refs.push(...toolResult.refs)
            await addStep({
              kind: 'tool',
              tool: toolCall.tool,
              args: toolCall.args || {},
              digest: toolResult.text,
              refs: toolResult.refs,
              ok,
              durationMs: Date.now() - toolStarted,
              stepTokens: promptTokens + completionTokens,
            })
            await mark(15 + ((usedTurns + turn + 1) / budget.maxSteps) * 65, `工具 ${usedTurns + turn + 1}/${budget.maxSteps}：${toolCall.tool}`)
            messages.push({ role: 'assistant', content: assistantText })
            messages.push({ role: 'user', content: `【工具 ${toolCall.tool} 结果】\n${toolResult.text.slice(0, 3000)}` })
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        await addStep({ kind: 'fallback', digest: `模型深挖中断，改用证据摘要：${sanitizeErrorMessage(message)}`, ok: false })
      }
    }
    // 结论可能混入原生协议标记或纯标记；剥离后为空则回退确定性摘要
    const cleanConclusion = stripToolProtocolFromAnswer(conclusion) || fallbackConclusion(bundle, counter, str(row.question))

    // 反方引用进入结论引文，但不参与置信度/证据强度计算
    const positiveRefs = dedupeRefs(refs)
    refs = dedupeRefs([...refs, ...counter.refs])
    const finalConclusion = withCitations(cleanConclusion, refs)
    const confidence = confidenceOf(positiveRefs)
    const evidenceStrength = strengthOf(positiveRefs)
    await addStep({ kind: 'conclusion', digest: finalConclusion, refs })
    await mark(90, '生成结论')

    await db.execute({
      sql: `UPDATE desk_investigations SET
              status = 'succeeded', progress = 100, steps_used = ?, tokens_used = ?, cost_micros = ?,
              conclusion = ?, confidence = ?, evidence_strength = ?, finished_at = ?
            WHERE id = ?`,
      args: [
        stepNo,
        tokens,
        Math.round(costMicros),
        finalConclusion,
        confidence,
        evidenceStrength,
        new Date().toISOString(),
        investigationId,
      ],
    })
    if (timedOut) {
      await addStep({ kind: 'budget', digest: `超出 ${Math.round(budget.timeoutMs / 1000)} 秒预算，已用初始证据收口`, ok: false })
    }
    await mark(100, '完成')
    return getInvestigation(investigationId) as Promise<InvestigationView>
  } catch (err) {
    await db.execute({
      sql: `UPDATE desk_investigations SET status = 'failed', error_message = ?, finished_at = ?,
            steps_used = ?, tokens_used = ?, cost_micros = ? WHERE id = ?`,
      args: [sanitizeErrorMessage(err instanceof Error ? err.message : String(err)), new Date().toISOString(), stepNo, tokens, Math.round(costMicros), investigationId],
    })
    throw err
  }
}

export async function createInvestigation(input: {
  alertId?: string
  judgmentId?: string
  question?: string
  triggerReason?: string
  manual?: boolean
  dedupeDate?: string
}): Promise<{ investigation: InvestigationView; created: boolean }> {
  if (!input.alertId && !input.judgmentId) throw new Error('需要 alertId 或 judgmentId')
  const db = await getDb()
  const budget = input.manual === false ? AUTO_BUDGET : MANUAL_BUDGET
  const kind = input.manual === false ? 'auto' : 'manual'
  const target = input.alertId || input.judgmentId

  let question = (input.question || '').trim()
  if (input.alertId) {
    const alert = await db.execute({ sql: 'SELECT title FROM alerts WHERE id = ?', args: [input.alertId] })
    const row = alert.rows[0]
    if (!row) throw new Error('预警不存在')
    if (!question) question = `核实预警「${str(row.title)}」：触发原因是否成立，影响路径与验证条件是什么？`
  }
  if (input.judgmentId) {
    const judgment = await db.execute({ sql: 'SELECT id FROM judgments WHERE id = ?', args: [input.judgmentId] })
    if (!judgment.rows[0]) throw new Error('判断不存在')
  }
  if (!question) question = '核实该判断的证据强度与失效条件。'
  // 自动深挖按被刷新的交易日去重：隔天重跑旧交易日不能重复烧模型预算。
  // 手动深挖同日可能针对同一目标问不同问题，必须把问题计入去重键，否则会复用旧结论。
  const questionKey = crypto.createHash('sha1').update(question).digest('hex').slice(0, 10)
  const dedupeKey = input.manual === false
    ? `${kind}:${target}:${input.dedupeDate || todayShanghai()}`
    : `${kind}:${target}:${input.dedupeDate || todayShanghai()}:${questionKey}`
  const triggerReason = input.triggerReason || (input.manual === false ? '自动触发' : '手动深挖')

  const id = crypto.randomUUID()
  // 去重键唯一：并发创建时只有一条能插入，另一条读取既有记录，避免 select-then-insert 竞争。
  const inserted = await db.execute({
    sql: `INSERT INTO desk_investigations
            (id, alert_id, judgment_id, lane, status, trigger_reason, question, budget_json, dedupe_key, created_at)
          VALUES (?, ?, ?, 'interactive', 'queued', ?, ?, ?, ?, ?)
          ON CONFLICT(dedupe_key) DO NOTHING`,
    args: [
      id,
      input.alertId ?? null,
      input.judgmentId ?? null,
      triggerReason,
      question,
      JSON.stringify(budget),
      dedupeKey,
      new Date().toISOString(),
    ],
  })
  if (Number(inserted.rowsAffected) > 0) {
    return { investigation: (await getInvestigation(id)) as InvestigationView, created: true }
  }

  const existing = await db.execute({
    sql: 'SELECT id, status FROM desk_investigations WHERE dedupe_key = ?',
    args: [dedupeKey],
  })
  const existingRow = existing.rows[0]
  if (!existingRow) throw new Error('调查入队失败')
  const existingId = str(existingRow.id)
  // 手动深挖允许当天重试失败的调查；自动深挖保持一天一次，避免失败循环。
  if (input.manual !== false && str(existingRow.status) === 'failed') {
    // status 守卫防并发重试把已 queued/running 的行打回队列。
    const requeued = await db.execute({
      sql: `UPDATE desk_investigations SET status = 'queued', progress = 0, error_message = NULL,
            started_at = NULL, finished_at = NULL, heartbeat_at = NULL, steps_used = 0,
            trigger_reason = ?, question = ? WHERE id = ? AND status = 'failed'`,
      args: [triggerReason, question, existingId],
    })
    return {
      investigation: (await getInvestigation(existingId)) as InvestigationView,
      created: Number(requeued.rowsAffected) > 0,
    }
  }
  return { investigation: (await getInvestigation(existingId)) as InvestigationView, created: false }
}

/** 按 id 重试失败的调查：沿用原问题与预算，只在 failed 态重排队。 */
export async function retryInvestigation(
  id: string,
): Promise<{ investigation: InvestigationView; created: boolean } | null> {
  const db = await getDb()
  // status 守卫防并发重试把已 queued/running 的行打回起点。
  const requeued = await db.execute({
    sql: `UPDATE desk_investigations SET status = 'queued', progress = 0, error_message = NULL,
          started_at = NULL, finished_at = NULL, heartbeat_at = NULL, steps_used = 0
        WHERE id = ? AND status = 'failed'`,
    args: [id],
  })
  const investigation = await getInvestigation(id)
  if (!investigation) return null
  return { investigation, created: Number(requeued.rowsAffected) > 0 }
}

/** 自动深挖：给最高分的几条预警入队，同一交易日同一预警只做一次。 */
export async function queueAutoInvestigations(tradeDate = todayShanghai()): Promise<string[]> {
  const db = await getDb()
  const res = await db.execute({
    sql: `SELECT * FROM alerts WHERE status = 'open' AND trade_date = ?
          ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'important' THEN 1 ELSE 2 END, triggered_at DESC
          LIMIT 4`,
    args: [tradeDate],
  })
  const ids: string[] = []
  for (const row of res.rows as unknown as Row[]) {
    const evidence = parseJson<unknown[]>(row.evidence_json, [])
    const trigger = investigationTrigger({
      severity: str(row.severity),
      category: str(row.category),
      industry: str(row.industry) || undefined,
      evidence,
    })
    if (trigger.score < AUTO_MIN_SCORE) continue
    const created = await createInvestigation({
      alertId: str(row.id),
      triggerReason: `自动深挖 ${trigger.score} 分：${trigger.reasons.join('、')}`,
      manual: false,
      dedupeDate: tradeDate,
    })
    if (created.created) ids.push(created.investigation.id)
  }
  return ids
}

function mapStep(step: Row): InvestigationStepView {
  return {
    stepNo: num(step.step_no),
    kind: str(step.kind),
    tool: str(step.tool) || undefined,
    digest: str(step.digest),
    refs: parseJson<string[]>(step.refs_json, []),
    ok: num(step.ok, 1) === 1,
    durationMs: step.duration_ms == null ? undefined : num(step.duration_ms),
    tokens: num(step.tokens),
    createdAt: str(step.created_at),
  }
}

function mapInvestigation(row: Row, steps: InvestigationStepView[]): InvestigationView {
  return {
    id: str(row.id),
    alertId: str(row.alert_id) || undefined,
    judgmentId: str(row.judgment_id) || undefined,
    symbolCode: str(row.symbol_code) || undefined,
    industry: str(row.industry) || undefined,
    plan: parseJson<ResearchPlayPlan | null>(row.plan_json, null) || undefined,
    approvedAt: str(row.approved_at) || undefined,
    status: str(row.status) as InvestigationStatus,
    triggerReason: str(row.trigger_reason),
    question: str(row.question),
    progress: num(row.progress),
    stepsUsed: num(row.steps_used),
    tokensUsed: num(row.tokens_used),
    costMicros: num(row.cost_micros),
    conclusion: str(row.conclusion) || undefined,
    confidence: str(row.confidence) ? (str(row.confidence) as DeskConfidence) : undefined,
    evidenceStrength: str(row.evidence_strength) ? (str(row.evidence_strength) as InvestigationView['evidenceStrength']) : undefined,
    feedback: str(row.feedback) ? (str(row.feedback) as InvestigationFeedback) : undefined,
    errorMessage: str(row.error_message) || undefined,
    createdAt: str(row.created_at),
    startedAt: str(row.started_at) || undefined,
    finishedAt: str(row.finished_at) || undefined,
    steps,
  }
}

export async function getInvestigation(id: string): Promise<InvestigationView | null> {
  const db = await getDb()
  const res = await db.execute({ sql: 'SELECT * FROM desk_investigations WHERE id = ?', args: [id] })
  const row = res.rows[0] as Row | undefined
  if (!row) return null
  const stepsRes = await db.execute({
    sql: 'SELECT * FROM desk_investigation_steps WHERE investigation_id = ? ORDER BY step_no ASC',
    args: [id],
  })
  return mapInvestigation(row, (stepsRes.rows as unknown as Row[]).map(mapStep))
}

export async function listInvestigations(
  opts: { status?: string; alertId?: string; judgmentId?: string; plannedOnly?: boolean; limit?: number } = {},
): Promise<InvestigationView[]> {
  const db = await getDb()
  const limit = Math.max(1, Math.min(50, opts.limit ?? 20))
  const where: string[] = []
  const args: unknown[] = []
  if (opts.status) {
    where.push('status = ?')
    args.push(opts.status)
  }
  if (opts.alertId) {
    where.push('alert_id = ?')
    args.push(opts.alertId)
  }
  if (opts.judgmentId) {
    where.push('judgment_id = ?')
    args.push(opts.judgmentId)
  }
  if (opts.plannedOnly) {
    where.push('plan_json IS NOT NULL')
  }
  const res = await db.execute({
    sql: `SELECT * FROM desk_investigations ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY created_at DESC LIMIT ?`,
    args: [...args, limit],
  })
  const rows = res.rows as unknown as Row[]
  if (!rows.length) return []
  // 一次取回所有步骤再分组，避免每条调查再打 2 次查询（limit=30 时 61 次）。
  const ids = rows.map((row) => str(row.id))
  const stepsRes = await db.execute({
    sql: `SELECT * FROM desk_investigation_steps
          WHERE investigation_id IN (${ids.map(() => '?').join(',')})
          ORDER BY investigation_id ASC, step_no ASC`,
    args: ids,
  })
  const stepsById = new Map<string, InvestigationStepView[]>()
  for (const step of stepsRes.rows as unknown as Row[]) {
    const key = str(step.investigation_id)
    const list = stepsById.get(key) || []
    list.push(mapStep(step))
    stepsById.set(key, list)
  }
  return rows.map((row) => mapInvestigation(row, stepsById.get(str(row.id)) || []))
}

export async function setInvestigationFeedback(
  id: string,
  feedback: InvestigationFeedback | null,
): Promise<boolean> {
  const db = await getDb()
  const r = await db.execute({
    sql: 'UPDATE desk_investigations SET feedback = ? WHERE id = ?',
    args: [feedback, id],
  })
  return r.rowsAffected > 0
}
