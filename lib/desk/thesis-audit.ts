/**
 * 论点巡检：把新闻/行情/预警/已有证据打包给模型，只产出“是否仍成立”的
 * 巡检建议；不改论点，采纳必须另走 thesis_update 的确认链路。
 * 成本边界：同论点 12h 复用、全库每日 LLM 巡检 6 次、单次运行最多 2–3 条。
 */
import crypto from 'crypto'
import { getDb } from '../db'
import { sanitizeErrorMessage } from '../safe-json'
import { chatCompletion } from '../llm/client'
import { costOf, llmConfigured, recordUsage } from '../cockpit/narrative'
import { createNotification } from '../cockpit/notifications'
import { findAdviceLanguage } from '../cockpit/validators'
import { DEMO_THESIS_ID_PREFIX } from '../cockpit/demo-markers'
import { dateShanghai, thesisStatusLabel } from '../cockpit/format'
import {
  CONFIDENCE_LABELS,
  THESIS_STATUSES,
  type ConfidenceLabel,
  type ThesisAuditEvidenceView,
  type ThesisAuditSuggestedPatch,
  type ThesisAuditView,
  type ThesisAuditVerdict,
  type ThesisStatus,
} from '../cockpit/types'

type Row = Record<string, unknown>

export const AUDIT_PROMPT_VERSION = 'thesis-audit-v1'
export const MAX_AUDITS_PER_RUN = 3
export const AUTO_AUDIT_LIMIT = 2
const MAX_LLM_AUDITS_PER_DAY = 6
const REUSE_WINDOW_MS = 12 * 3600_000
const AUDIT_TIMEOUT_MS = 30_000
const MAX_SUMMARY = 240
const MAX_EVIDENCE_CITATIONS = 6
const MAX_EVIDENCE_REFS = 12
const MAX_REASON = 120
const MAX_NEWS_DAYS = 30

const VERDICTS: ThesisAuditVerdict[] = ['healthy', 'weakened', 'broken', 'insufficient']
const SEVERITY_LABELS: Record<string, string> = {
  info: '提示',
  watch: '关注',
  important: '重要',
  critical: '紧急',
}

interface ThesisRow {
  id: string
  code: string
  title: string
  claim: string
  horizon: string
  status: ThesisStatus
  confidence: ConfidenceLabel
  invalidation: string[]
  updatedAt: string
  name: string
  industry: string
}

interface EvidenceRef extends ThesisAuditEvidenceView {
  direction?: string
}

export interface ThesisAuditRunResult {
  /** 本次新生成的巡检（含证据不足的确定性结论）。 */
  audits: ThesisAuditView[]
  /** 12h 内已有巡检，直接复用，未产生模型调用。 */
  reused: ThesisAuditView[]
  failures: Array<{ thesisId: string; error: string }>
  skipped: Array<{ thesisId: string; reason: string }>
  noLlm?: boolean
}

function str(value: unknown, fallback = ''): string {
  return value == null ? fallback : String(value)
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function pct(value: number | null): string {
  return value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
}

/** 上海日界的 ISO 时间：每日限额按用户所在时区切日，而不是 UTC。 */
function shanghaiDayStart(now: Date): string {
  const shifted = new Date(now.getTime() + 8 * 3600_000)
  const startUtc = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
  ) - 8 * 3600_000
  return new Date(startUtc).toISOString()
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === 'string') return [item]
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>
        return [obj.name, obj.code].filter((part): part is string => typeof part === 'string')
      }
      return []
    }).map((item) => item.trim()).filter(Boolean)
  }
  if (typeof value !== 'string' || !value.trim()) return []
  const parsed = parseJson<unknown>(value, null)
  if (Array.isArray(parsed)) return stringList(parsed)
  return value.split(/[,，、;；|]/).map((item) => item.trim()).filter(Boolean)
}

async function loadThesis(db, thesisId: string): Promise<ThesisRow | null> {
  const res = await db.execute({
    sql: `SELECT t.id, t.code, t.title, t.claim, t.horizon, t.status, t.confidence,
                 t.invalidation_json, t.updated_at, s.name, s.industry_l1
          FROM theses t LEFT JOIN symbols s ON s.code = t.code
          WHERE t.id = ?`,
    args: [thesisId],
  })
  const row = res.rows[0] as Row | undefined
  if (!row) return null
  return {
    id: str(row.id),
    code: str(row.code),
    title: str(row.title),
    claim: str(row.claim),
    horizon: str(row.horizon),
    status: str(row.status) as ThesisStatus,
    confidence: str(row.confidence) as ConfidenceLabel,
    invalidation: parseJson<string[]>(row.invalidation_json, []),
    updatedAt: str(row.updated_at),
    name: str(row.name),
    industry: str(row.industry_l1),
  }
}

async function gatherEvidence(db, thesis: ThesisRow, now: Date): Promise<EvidenceRef[]> {
  const refs: EvidenceRef[] = []
  const thesisEvidence = await db.execute({
    sql: `SELECT id, direction, summary, source_document_id, observed_at
          FROM thesis_evidence WHERE thesis_id = ? ORDER BY id ASC LIMIT 8`,
    args: [thesis.id],
  })
  for (const row of thesisEvidence.rows as unknown as Row[]) {
    const direction = str(row.direction)
    refs.push({
      ref: '',
      kind: 'thesis_evidence',
      label: `已有证据·${{ support: '支撑', oppose: '反方', neutral: '中性' }[direction] || direction}`,
      detail: clip(str(row.summary), 220),
      observedAt: str(row.observed_at),
      refId: str(row.id),
      direction,
    })
  }

  const newsSince = new Date(now.getTime() - MAX_NEWS_DAYS * 86400_000).toISOString()
  const newsRes = await db.execute({
    sql: `SELECT n.id AS news_id, n.title, n.published_at, n.source, n.docurl,
                 a.signal_score, a.summary, a.companies, a.industries
          FROM news_archive n LEFT JOIN analysis_result a ON a.news_id = n.id
          WHERE n.published_at >= ?
          ORDER BY n.published_at DESC LIMIT 150`,
    args: [newsSince],
  })
  const newsRefs: EvidenceRef[] = []
  for (const row of newsRes.rows as unknown as Row[]) {
    const title = str(row.title)
    const summary = str(row.summary)
    const body = `${title} ${summary}`
    const companies = stringList(row.companies)
    const industries = stringList(row.industries)
    const companyHit = companies.some((item) => item.includes(thesis.code) || (thesis.name && item.includes(thesis.name)))
      || body.includes(thesis.code)
      || (thesis.name.length > 1 && body.includes(thesis.name))
    const industryHit = Boolean(thesis.industry)
      && (industries.some((item) => item === thesis.industry)
        || (body.includes(thesis.industry) && (num(row.signal_score) ?? 0) >= 3))
    if (!companyHit && !industryHit) continue
    const score = num(row.signal_score)
    const published = str(row.published_at)
    newsRefs.push({
      ref: '',
      kind: 'news',
      label: `新闻·${dateShanghai(published) || published.slice(0, 10)}${score != null ? `·信号${score}` : ''}`,
      detail: clip([title, summary].filter(Boolean).join('：'), 220),
      observedAt: published,
      refId: str(row.news_id),
      url: str(row.docurl) || undefined,
    })
    if (newsRefs.length >= 6) break
  }
  refs.push(...newsRefs)

  const barsRes = await db.execute({
    sql: `SELECT trade_date, close FROM market_bars
          WHERE code = ? AND adjust_type = 'raw' ORDER BY trade_date DESC LIMIT 60`,
    args: [thesis.code],
  })
  const bars = (barsRes.rows as unknown as Row[]).map((row) => ({
    date: str(row.trade_date),
    close: num(row.close),
  })).filter((bar) => bar.close != null).reverse()
  if (bars.length > 0) {
    const latest = bars[bars.length - 1]
    const close = latest.close as number
    const change = (days: number): number | null => {
      if (bars.length <= days) return null
      const past = bars[bars.length - 1 - days].close as number
      return past > 0 ? (close / past - 1) * 100 : null
    }
    refs.push({
      ref: '',
      kind: 'price',
      label: `行情·${latest.date}`,
      detail: `收盘 ${close.toFixed(2)}；近 5 个交易日 ${pct(change(5))}；近 20 个交易日 ${pct(change(20))}`,
      observedAt: `${latest.date}T00:00:00+08:00`,
      refId: thesis.code,
    })
  }

  const alertsSince = new Date(now.getTime() - MAX_NEWS_DAYS * 86400_000).toISOString()
  const alertsRes = await db.execute({
    sql: `SELECT id, severity, title, summary, triggered_at FROM alerts
          WHERE symbol_code = ? AND triggered_at >= ?
          ORDER BY triggered_at DESC LIMIT 4`,
    args: [thesis.code, alertsSince],
  })
  for (const row of alertsRes.rows as unknown as Row[]) {
    const severity = str(row.severity)
    refs.push({
      ref: '',
      kind: 'alert',
      label: `预警·${SEVERITY_LABELS[severity] || severity}·${dateShanghai(str(row.triggered_at)) || str(row.triggered_at).slice(0, 10)}`,
      detail: clip(`${str(row.title)}：${str(row.summary)}`, 220),
      observedAt: str(row.triggered_at),
      refId: str(row.id),
    })
  }

  return refs.slice(0, MAX_EVIDENCE_REFS).map((ref, index) => ({ ...ref, ref: `E${index + 1}` }))
}

function extractJson(text: string): Record<string, unknown> {
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('模型未返回 JSON 巡检结果')
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('巡检结果不是对象')
    }
    return parsed as Record<string, unknown>
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error('巡检结果不是有效 JSON')
    throw err
  }
}

function safeText(value: string, max: number): string {
  const text = value.trim()
  if (!text || text.length > max) throw new Error(`巡检文本需为 1–${max} 字`)
  if (findAdviceLanguage(text).length > 0) throw new Error('巡检文本包含交易指令或收益承诺')
  return text
}

interface AuditOutput {
  verdict: ThesisAuditVerdict
  summary: string
  cited: EvidenceRef[]
  suggested: ThesisAuditSuggestedPatch | null
}

function parseAuditOutput(raw: Record<string, unknown>, refs: EvidenceRef[], thesis: ThesisRow): AuditOutput {
  const verdict = str(raw.verdict) as ThesisAuditVerdict
  if (!VERDICTS.includes(verdict)) throw new Error('巡检结论不在允许范围内')

  const summary = safeText(str(raw.summary), MAX_SUMMARY)
  const rawEvidence = Array.isArray(raw.evidence) ? raw.evidence : []
  if (rawEvidence.length < 1 || rawEvidence.length > MAX_EVIDENCE_CITATIONS) {
    throw new Error(`巡检引用需为 1–${MAX_EVIDENCE_CITATIONS} 条`)
  }
  const byRef = new Map(refs.map((ref) => [ref.ref, ref]))
  const cited: EvidenceRef[] = []
  const seen = new Set<string>()
  for (const item of rawEvidence) {
    const row = item && typeof item === 'object' ? item as Record<string, unknown> : {}
    const refId = str(row.ref).trim()
    if (!byRef.has(refId) || seen.has(refId)) throw new Error('巡检引用了不存在的证据编号')
    seen.add(refId)
    const note = str(row.note).trim()
    if (note) safeText(note, 100)
    cited.push({ ...(byRef.get(refId) as EvidenceRef), note: note || undefined })
  }

  let suggested: ThesisAuditSuggestedPatch | null = null
  const rawSuggested = raw.suggested && typeof raw.suggested === 'object' && !Array.isArray(raw.suggested)
    ? raw.suggested as Record<string, unknown>
    : null
  if (rawSuggested) {
    const patch: ThesisAuditSuggestedPatch = {}
    const status = str(rawSuggested.status)
    if (status && (THESIS_STATUSES as readonly string[]).includes(status) && status !== thesis.status) {
      patch.status = status as ThesisStatus
    }
    const confidence = str(rawSuggested.confidence)
    if (confidence && (CONFIDENCE_LABELS as readonly string[]).includes(confidence) && confidence !== thesis.confidence) {
      patch.confidence = confidence as ConfidenceLabel
    }
    const reason = str(rawSuggested.reason).trim()
    if (reason) patch.reason = safeText(reason, MAX_REASON)
    if (patch.status || patch.confidence) suggested = patch
  }

  if (verdict === 'insufficient') {
    suggested = null
  } else if (verdict === 'healthy') {
    if (suggested?.status && ['weakened', 'broken'].includes(suggested.status)) {
      delete suggested.status
    }
  } else if (verdict === 'weakened') {
    if (suggested?.status && ['active', 'strengthened'].includes(suggested.status)) {
      delete suggested.status
    }
  } else if (verdict === 'broken') {
    if (!suggested) suggested = {}
    if (!suggested.status || !['broken', 'review_due'].includes(suggested.status)) {
      suggested.status = 'broken'
    }
  }
  if (suggested && !suggested.status && !suggested.confidence) suggested = null

  // 反证结论必须至少引用两条证据，且包含一条非“支撑”的旧证据；不足则降级为证据不足。
  if (verdict === 'weakened' || verdict === 'broken') {
    const hasFreshCounter = cited.some((ref) => (
      ref.kind !== 'thesis_evidence' || ref.direction === 'oppose'
    ))
    if (cited.length < 2 || !hasFreshCounter) {
      return {
        verdict: 'insufficient',
        summary: '模型给出的反证不足两条或缺少独立反证，本次不调整论点。',
        cited,
        suggested: null,
      }
    }
  }

  return { verdict, summary, cited, suggested }
}

function buildPrompt(thesis: ThesisRow, refs: EvidenceRef[]): { system: string; user: string } {
  const system = '你是一名严谨的 A 股投研论点巡检员。只判断论点在现有证据下是否仍成立，'
    + '输出可审计的结论；不预测股价，不提供任何交易动作、目标价或收益承诺。'
  const user = [
    `论点：${thesis.title}`,
    `标的：${thesis.code}${thesis.name ? ` ${thesis.name}` : ''}${thesis.industry ? `（${thesis.industry}）` : ''}`,
    `当前状态：${thesisStatusLabel(thesis.status)}｜置信度：${thesis.confidence}`,
    `主张：${thesis.claim}`,
    `时间范围：${thesis.horizon || '未填写'}`,
    `失效条件：${thesis.invalidation.length ? thesis.invalidation.join('；') : '未填写'}`,
    '',
    '可用证据（只能引用下列编号，不得编造或引用未列出的信息）：',
    ...refs.map((ref) => `[${ref.ref}] ${ref.kind}｜${ref.observedAt || '时间未知'}｜${ref.label}\n${ref.detail}`),
    '',
    '只输出严格 JSON，不要 Markdown 代码块：',
    '{"verdict":"healthy|weakened|broken|insufficient","summary":"不超过120字",',
    '"evidence":[{"ref":"E1","note":"不超过60字"}],',
    '"suggested":{"status":"active|strengthened|weakened|broken|review_due","confidence":"低|中|高","reason":"不超过80字"}|null}',
    '',
    '规则：',
    '1. weakened/broken 至少引用两条证据，且至少一条不是支撑该论点的旧证据。',
    '2. insufficient 时 suggested 必须为 null。',
    '3. 没有实质变化时 suggested 为 null；不得复述当前状态与置信度。',
    '4. 不得出现买入/卖出/加仓/减仓/目标价/止损/预期收益等表述。',
  ].join('\n')
  return { system, user }
}

function mapAudit(row: Row, current?: { title: string; code: string; updatedAt: string }): ThesisAuditView {
  const storedVersion = str(row.thesis_updated_at)
  return {
    id: str(row.id),
    thesisId: str(row.thesis_id),
    thesisTitle: current?.title || `论点 ${str(row.code)}`,
    thesisCode: current?.code || str(row.code),
    verdict: str(row.verdict) as ThesisAuditVerdict,
    summary: str(row.summary),
    evidence: parseJson<ThesisAuditEvidenceView[]>(row.evidence_json, []),
    suggestedPatch: parseJson<ThesisAuditSuggestedPatch | null>(row.suggested_patch_json, null),
    createdAt: str(row.created_at),
    thesisUpdatedAt: storedVersion || undefined,
    stale: current ? (!storedVersion || storedVersion !== current.updatedAt) : true,
    appliedAt: str(row.applied_at) || undefined,
    dismissedAt: str(row.dismissed_at) || undefined,
    model: str(row.model) || undefined,
  }
}

async function countLlmAuditsToday(db, now: Date): Promise<number> {
  const res = await db.execute({
    sql: 'SELECT COUNT(*) AS n FROM thesis_audit WHERE created_at >= ? AND model IS NOT NULL',
    args: [shanghaiDayStart(now)],
  })
  return Number(res.rows[0]?.n || 0)
}

async function findReusableAudit(db, thesisId: string, now: Date): Promise<ThesisAuditView | null> {
  const since = new Date(now.getTime() - REUSE_WINDOW_MS).toISOString()
  const res = await db.execute({
    sql: `SELECT * FROM thesis_audit
          WHERE thesis_id = ? AND created_at >= ? AND applied_at IS NULL AND dismissed_at IS NULL
          ORDER BY created_at DESC LIMIT 1`,
    args: [thesisId, since],
  })
  if (!res.rows[0]) return null
  const thesis = await loadThesis(db, thesisId)
  return mapAudit(res.rows[0] as unknown as Row, thesis ? {
    title: thesis.title,
    code: thesis.code,
    updatedAt: thesis.updatedAt,
  } : undefined)
}

async function insertAudit(
  db,
  input: {
    thesis: ThesisRow
    verdict: ThesisAuditVerdict
    summary: string
    evidence: ThesisAuditEvidenceView[]
    suggested: ThesisAuditSuggestedPatch | null
    model: string | null
    costMicros: number
    now: Date
  },
): Promise<ThesisAuditView> {
  const id = crypto.randomUUID()
  const nowIso = input.now.toISOString()
  await db.execute({
    sql: `INSERT INTO thesis_audit
          (id, thesis_id, thesis_updated_at, code, verdict, summary, evidence_json,
           suggested_patch_json, prompt_version, model, cost_micros, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      input.thesis.id,
      input.thesis.updatedAt,
      input.thesis.code,
      input.verdict,
      input.summary,
      JSON.stringify(input.evidence),
      input.suggested ? JSON.stringify(input.suggested) : null,
      AUDIT_PROMPT_VERSION,
      input.model,
      input.costMicros,
      nowIso,
    ],
  })
  // 巡检只更新复核时间；updated_at 留给用户编辑，才能识别“建议已过期”。
  await db.execute({
    sql: 'UPDATE theses SET last_reviewed_at = ? WHERE id = ?',
    args: [nowIso, input.thesis.id],
  })
  return {
    id,
    thesisId: input.thesis.id,
    thesisTitle: input.thesis.title,
    thesisCode: input.thesis.code,
    verdict: input.verdict,
    summary: input.summary,
    evidence: input.evidence,
    suggestedPatch: input.suggested,
    createdAt: nowIso,
    thesisUpdatedAt: input.thesis.updatedAt,
    stale: false,
    model: input.model || undefined,
  }
}

async function notifyAudit(view: ThesisAuditView): Promise<void> {
  if (!view.suggestedPatch) return
  try {
    await createNotification({
      id: `thesis-audit:${view.id}`,
      kind: 'thesis_audit',
      severity: view.verdict === 'broken' ? 'critical' : 'warn',
      title: `论点巡检：${view.thesisTitle}`.slice(0, 200),
      body: view.summary.slice(0, 1000),
      deepLink: '/agent?tab=research',
    })
  } catch (err) {
    console.error('[thesis-audit] notify', err instanceof Error ? err.message : err)
  }
}

export async function getThesisAudit(auditId: string): Promise<ThesisAuditView | null> {
  const db = await getDb()
  const res = await db.execute({ sql: 'SELECT * FROM thesis_audit WHERE id = ?', args: [auditId] })
  if (!res.rows[0]) return null
  const row = res.rows[0] as unknown as Row
  const thesis = await loadThesis(db, str(row.thesis_id))
  return mapAudit(row, thesis ? {
    title: thesis.title,
    code: thesis.code,
    updatedAt: thesis.updatedAt,
  } : undefined)
}

export async function listThesisAudits(options: { thesisId?: string; limit?: number } = {}): Promise<ThesisAuditView[]> {
  const db = await getDb()
  const limit = Math.max(1, Math.min(50, options.limit ?? 20))
  const thesisId = options.thesisId?.trim()
  const res = await db.execute({
    sql: `SELECT a.*, t.title AS current_title, t.code AS current_code, t.updated_at AS current_updated_at
          FROM thesis_audit a LEFT JOIN theses t ON t.id = a.thesis_id
          WHERE a.dismissed_at IS NULL ${thesisId ? 'AND a.thesis_id = ?' : ''}
          ORDER BY a.created_at DESC LIMIT ?`,
    args: thesisId ? [thesisId, limit] : [limit],
  })
  return (res.rows as unknown as Row[]).map((row) => mapAudit(
    row,
    row.current_updated_at != null
      ? { title: str(row.current_title), code: str(row.current_code), updatedAt: str(row.current_updated_at) }
      : undefined,
  ))
}

export async function dismissThesisAudit(auditId: string, now = new Date()): Promise<boolean> {
  const db = await getDb()
  const res = await db.execute({
    sql: `UPDATE thesis_audit SET dismissed_at = ?
          WHERE id = ? AND applied_at IS NULL AND dismissed_at IS NULL`,
    args: [now.toISOString(), auditId],
  })
  return Number(res.rowsAffected) > 0
}

export async function markThesisAuditApplied(auditId: string, actionId: string, now = new Date()): Promise<void> {
  const db = await getDb()
  await db.execute({
    sql: `UPDATE thesis_audit SET applied_at = ?, applied_action_id = ?
          WHERE id = ? AND applied_at IS NULL`,
    args: [now.toISOString(), actionId, auditId],
  })
}

async function runOneAudit(
  db,
  thesis: ThesisRow,
  options: { now: Date; notify: boolean; taskId?: string | null },
): Promise<ThesisAuditView> {
  const refs = await gatherEvidence(db, thesis, options.now)
  if (refs.length < 2) {
    const view = await insertAudit(db, {
      thesis,
      verdict: 'insufficient',
      summary: '现有证据不足（少于 2 条），本次不做状态调整。',
      evidence: refs.slice(0, MAX_EVIDENCE_CITATIONS),
      suggested: null,
      model: null,
      costMicros: 0,
      now: options.now,
    })
    return view
  }

  const prompt = buildPrompt(thesis, refs)
  const startedAt = Date.now()
  const result = await chatCompletion({
    systemPrompt: prompt.system,
    userMessage: prompt.user,
    temperature: 0.1,
    maxTokens: 700,
    timeoutMs: AUDIT_TIMEOUT_MS,
  })
  const output = parseAuditOutput(extractJson(result.content || ''), refs, thesis)
  const costMicros = costOf(result.usage)
  await recordUsage({
    taskId: options.taskId || undefined,
    model: result.model,
    usage: result.usage,
    costMicros,
    latencyMs: Date.now() - startedAt,
  })
  const view = await insertAudit(db, {
    thesis,
    verdict: output.verdict,
    summary: output.summary,
    evidence: output.cited,
    suggested: output.suggested,
    model: result.model || null,
    costMicros,
    now: options.now,
  })
  if (options.notify) await notifyAudit(view)
  return view
}

/**
 * 运行巡检。不传 thesisIds 时按“最久未复核”轮转，单次上限 2–3 条。
 * noLlm 时直接返回，不产生任何确定性巡检，避免把“没配模型”误当成“证据不足”。
 */
export async function runThesisAudits(options: {
  thesisIds?: string[]
  limit?: number
  force?: boolean
  notify?: boolean
  taskId?: string | null
  now?: Date
} = {}): Promise<ThesisAuditRunResult> {
  const result: ThesisAuditRunResult = { audits: [], reused: [], failures: [], skipped: [] }
  if (!(await llmConfigured())) {
    result.noLlm = true
    return result
  }

  const db = await getDb()
  const now = options.now ?? new Date()
  const limit = Math.max(1, Math.min(MAX_AUDITS_PER_RUN, options.limit ?? AUTO_AUDIT_LIMIT))
  const requestedIds = (options.thesisIds || []).map((id) => id.trim()).filter(Boolean)

  const candidates: ThesisRow[] = []
  if (requestedIds.length > 0) {
    for (const id of requestedIds.slice(0, limit)) {
      if (id.startsWith(DEMO_THESIS_ID_PREFIX)) {
        result.skipped.push({ thesisId: id, reason: '示例论点只读' })
        continue
      }
      const thesis = await loadThesis(db, id)
      if (!thesis) {
        result.failures.push({ thesisId: id, error: '论点不存在' })
        continue
      }
      candidates.push(thesis)
    }
  } else {
    const res = await db.execute({
      sql: `SELECT id FROM theses WHERE id NOT LIKE ?
            ORDER BY COALESCE(last_reviewed_at, '') ASC, updated_at ASC LIMIT ?`,
      args: [`${DEMO_THESIS_ID_PREFIX}%`, limit],
    })
    for (const row of res.rows as unknown as Row[]) {
      const thesis = await loadThesis(db, str(row.id))
      if (thesis) candidates.push(thesis)
    }
  }

  let remaining = MAX_LLM_AUDITS_PER_DAY - await countLlmAuditsToday(db, now)
  for (const thesis of candidates) {
    try {
      if (!options.force) {
        const reusable = await findReusableAudit(db, thesis.id, now)
        // 论点在巡检后被编辑过：旧结论已失效，必须重新巡检而不是复用。
        if (reusable && !reusable.stale) {
          result.reused.push(reusable)
          continue
        }
      }
      if (remaining <= 0) {
        result.skipped.push({ thesisId: thesis.id, reason: '今日巡检次数已用完' })
        continue
      }
      // 证据不足的巡检不调模型，不占用每日模型额度。
      const view = await runOneAudit(db, thesis, {
        now,
        notify: options.notify === true,
        taskId: options.taskId,
      })
      if (view.model) remaining = Math.max(0, remaining - 1)
      result.audits.push(view)
    } catch (err) {
      remaining = Math.max(0, remaining - 1)
      result.failures.push({ thesisId: thesis.id, error: sanitizeErrorMessage(err) })
    }
  }
  return result
}
