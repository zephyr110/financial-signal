/**
 * Agent 安全动作：模型只写“提案”，用户确认后才执行。
 * 执行入口统一走 resolveAgentAction，payload 按类型白名单校验。
 */
import crypto from 'crypto'
import { getDb, getEventThreadById } from '../db'
import { sanitizeErrorMessage } from '../safe-json'
import { AGENT_ACTION_TYPES, type AgentActionType } from './action-types'
import { createNotification } from '../cockpit/notifications'
import { normalizeCode } from '../cockpit/codes'
import { DEMO_JOURNAL_PREFIX, DEMO_THESIS_ID_PREFIX } from '../cockpit/demo-markers'
import { thesisStatusLabel } from '../cockpit/format'
import { parseEntryId } from '../cockpit/ids'
import { lookupSymbolName, resolveSymbolName } from '../cockpit/symbol-search'
import { enqueueTask, scheduleTaskDrain, TASK_TYPES } from '../cockpit/tasks'
import { CONFIDENCE_LABELS, THESIS_STATUSES, type TaskType } from '../cockpit/types'
import { findAdviceLanguage, validateThesis } from '../cockpit/validators'
import { findWatchlistItem, removeWatchlistItem, upsertWatchlistItem } from '../cockpit/watchlist-store'
import { upsertAgentMemory, type MemoryScope } from './memory'
import { addProjectItem, type ProjectItemKind } from './projects'
import {
  createResearchWatch,
  deleteResearchWatch,
  getResearchWatch,
  validateResearchWatchRule,
} from '../desk/research-watch'
import {
  buildResearchPlan,
  createResearchPlay,
  RESEARCH_PLAY_TEMPLATES,
} from '../desk/research-play'
import type { ResearchPlayTemplate } from '../desk/types'

export type { AgentActionType } from './action-types'
export type AgentActionStatus = 'proposed' | 'confirmed' | 'rejected' | 'expired' | 'failed'

export interface AgentActionView {
  id: string
  sessionId?: string
  turnId?: string
  /** 提案所属账号；历史动作为 undefined（legacy 全局） */
  userId?: number
  type: AgentActionType
  payload: Record<string, unknown>
  status: AgentActionStatus
  result?: Record<string, unknown>
  errorMessage?: string
  createdAt: string
  expiresAt?: string
  resolvedAt?: string
}

type Row = Record<string, unknown>

const MEMORY_SCOPES: MemoryScope[] = ['user', 'project', 'industry', 'symbol']
const PROJECT_KINDS: ProjectItemKind[] = ['note', 'evidence', 'judgment', 'document', 'symbol']
const THESIS_FIELD_LABELS: Record<string, string> = {
  code: '代码',
  title: '标题',
  claim: '主张',
  horizon: '期限',
  status: '状态',
  confidence: '置信度',
  invalidation: '失效条件',
}
const ACTION_TTL_HOURS = 24
const WATCH_TRIGGER_LABELS: Record<string, string> = {
  news: '新闻关键词',
  price: '价格波动',
  alert: '预警事件',
}

function str(value: unknown, fallback = ''): string {
  return value == null ? fallback : String(value)
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

/** 稳定的 payload 序列化：键序不同但语义相同的补丁必须命中同一条待确认提案。 */
function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
  return `{${entries.join(',')}}`
}

function mapAction(row: Row): AgentActionView {
  return {
    id: str(row.id),
    sessionId: str(row.session_id) || undefined,
    turnId: str(row.turn_id) || undefined,
    userId: row.user_id == null ? undefined : Number(row.user_id),
    type: str(row.type) as AgentActionType,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    status: str(row.status) as AgentActionStatus,
    result: parseJson<Record<string, unknown> | undefined>(row.result_json, undefined),
    errorMessage: str(row.error_message) || undefined,
    createdAt: str(row.created_at),
    expiresAt: str(row.expires_at) || undefined,
    resolvedAt: str(row.resolved_at) || undefined,
  }
}

function sanitizeParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>).slice(0, 12)) {
    if (key === 'lane') continue // lane 由任务类型决定，模型不能把交互任务塞进核心链路
    if (typeof raw === 'string') out[key] = raw.slice(0, 200)
    else if (typeof raw === 'number' && Number.isFinite(raw)) out[key] = raw
    else if (typeof raw === 'boolean') out[key] = raw
  }
  return out
}

/** 模型常把股票代码写成 JSON 数字；统一按字符串解析，与 watchlist_add 保持一致。 */
function asCodeInput(value: unknown): unknown {
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
}

function rejectAdvice(text: string): void {
  const hits = findAdviceLanguage(text)
  if (hits.length) throw new Error(`内容包含禁止表述：${hits[0]}`)
}

/** 论点补丁只接受页面可编辑的字段；证据不开放给 Agent，避免编造。 */
function validateThesisPatch(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('更新论点需要 patch 对象')
  const allowed = ['code', 'title', 'claim', 'horizon', 'status', 'confidence', 'invalidation']
  const patch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.includes(key)) throw new Error(`不支持的论点字段：${key}`)
    if (key === 'code') {
      const code = normalizeCode(asCodeInput(value))
      if (!code) throw new Error('论点代码格式无效')
      patch.code = code
    } else if (key === 'title') {
      const title = typeof value === 'string' ? value.trim() : ''
      if (!title || title.length > 80) throw new Error('论点标题需为 1–80 字')
      rejectAdvice(title)
      patch.title = title
    } else if (key === 'claim') {
      const claim = typeof value === 'string' ? value.trim() : ''
      if (!claim || claim.length > 300) throw new Error('论点主张需为 1–300 字')
      rejectAdvice(claim)
      patch.claim = claim
    } else if (key === 'horizon') {
      const horizon = typeof value === 'string' ? value.trim() : ''
      if (!horizon || horizon.length > 40) throw new Error('论点期限需为 1–40 字')
      patch.horizon = horizon
    } else if (key === 'status') {
      const status = String(value)
      if (!(THESIS_STATUSES as readonly string[]).includes(status)) throw new Error('论点状态无效')
      patch.status = status
    } else if (key === 'confidence') {
      const confidence = String(value)
      if (!(CONFIDENCE_LABELS as readonly string[]).includes(confidence)) throw new Error('论点置信度应为低、中或高')
      patch.confidence = confidence
    } else if (key === 'invalidation') {
      if (!Array.isArray(value)) throw new Error('失效条件需为数组')
      const lines = value
        .filter((line): line is string => typeof line === 'string')
        .map((line) => line.trim())
        .filter(Boolean)
      if (lines.length === 0 || lines.length > 10 || lines.some((line) => line.length > 160)) {
        throw new Error('失效条件需为 1–10 条，每条不超过 160 字')
      }
      for (const line of lines) rejectAdvice(line)
      patch.invalidation = lines
    }
  }
  if (Object.keys(patch).length === 0) throw new Error('更新论点至少需要一个字段')
  return patch
}

/** 只保留白名单字段与长度上限，非法 payload 直接拒绝。 */
export function validateActionPayload(type: AgentActionType, payload: Record<string, unknown>): Record<string, unknown> {
  if (!AGENT_ACTION_TYPES.includes(type)) throw new Error('动作类型无效')
  switch (type) {
    case 'watch_event': {
      const eventId = payload.eventId == null ? '' : String(payload.eventId).trim().slice(0, 80)
      const rawCode = payload.code == null ? '' : String(payload.code).trim().slice(0, 20)
      const code = rawCode ? normalizeCode(rawCode) : null
      if (rawCode && !code) throw new Error('股票代码格式无效')
      const title = payload.title == null ? '' : String(payload.title).trim().slice(0, 200)
      const note = payload.note == null ? '' : String(payload.note).trim().slice(0, 500)
      if (!eventId && !code && !title) throw new Error('关注动作需要 eventId、code 或 title')
      return { ...(eventId ? { eventId } : {}), ...(code ? { code } : {}), ...(title ? { title } : {}), ...(note ? { note } : {}) }
    }
    case 'create_task': {
      const taskType = String(payload.type || '') as TaskType
      if (!TASK_TYPES.includes(taskType)) throw new Error('任务类型不在白名单内')
      const params = sanitizeParams(payload.params)
      // 与 /api/cockpit/tasks 保持同一套必填校验，避免确认一个注定失败的任务。
      if (params.tradeDate !== undefined && (typeof params.tradeDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(params.tradeDate))) {
        throw new Error('tradeDate 格式应为 YYYY-MM-DD')
      }
      if (taskType === 'ask' && (typeof params.question !== 'string' || !params.question.trim())) {
        throw new Error('问答任务需要 question')
      }
      if (taskType === 'symbol_deep_dive' && (typeof params.code !== 'string' || !params.code.trim())) {
        throw new Error('个股深挖需要 code')
      }
      // Agent 的工具输出不含内部调查 id，按预警/判断引用发起才可达。
      if (taskType === 'desk_investigation'
        && !['investigationId', 'alertId', 'judgmentId'].some((k) => typeof params[k] === 'string' && String(params[k]).trim())) {
        throw new Error('深挖任务需要 investigationId、alertId 或 judgmentId')
      }
      return { type: taskType, params }
    }
    case 'pin_project': {
      const projectId = String(payload.projectId || '').trim()
      const kind = String(payload.kind || '') as ProjectItemKind
      const refId = String(payload.refId || '').trim().slice(0, 200)
      if (!projectId) throw new Error('项目动作需要 projectId')
      if (!PROJECT_KINDS.includes(kind)) throw new Error('项目条目类型无效')
      if (!refId) throw new Error('项目动作需要 refId')
      const title = payload.title == null ? '' : String(payload.title).trim().slice(0, 200)
      const note = payload.note == null ? '' : String(payload.note).trim().slice(0, 1000)
      return { projectId, kind, refId, ...(title ? { title } : {}), ...(note ? { note } : {}) }
    }
    case 'save_memory': {
      const scope = String(payload.scope || 'user') as MemoryScope
      if (!MEMORY_SCOPES.includes(scope)) throw new Error('记忆 scope 无效')
      const key = String(payload.key || '').trim().slice(0, 80)
      const value = String(payload.value || '').trim().slice(0, 2000)
      if (key.length < 2 || !value) throw new Error('记忆需要 key 与 value')
      const projectId = payload.projectId == null ? '' : String(payload.projectId).trim()
      const confidence = Number(payload.confidence)
      return {
        scope,
        key,
        value,
        ...(projectId ? { projectId } : {}),
        ...(Number.isFinite(confidence) ? { confidence: Math.max(0, Math.min(0.95, confidence)) } : {}),
      }
    }
    case 'watchlist_add': {
      const rawCode = payload.code == null ? '' : String(payload.code).trim()
      const code = rawCode ? normalizeCode(rawCode) : null
      if (rawCode && !code) throw new Error('股票代码格式无效')
      const name = payload.name == null ? '' : String(payload.name).trim().slice(0, 40)
      if (!code && !name) throw new Error('加入自选需要股票代码或名称')
      const note = payload.note == null ? '' : String(payload.note).trim()
      if (note.length > 200) throw new Error('自选备注最多 200 字')
      return { ...(code ? { code } : {}), ...(name ? { name } : {}), ...(note ? { note } : {}) }
    }
    case 'watchlist_remove': {
      const code = normalizeCode(asCodeInput(payload.code))
      if (!code) throw new Error('移出自选需要有效股票代码')
      return { code }
    }
    case 'watchlist_note': {
      const code = normalizeCode(asCodeInput(payload.code))
      if (!code) throw new Error('修改自选备注需要有效股票代码')
      if (typeof payload.note !== 'string') throw new Error('修改自选备注需要 note 文本')
      const note = payload.note.trim()
      if (note.length > 200) throw new Error('自选备注最多 200 字')
      return { code, note }
    }
    case 'thesis_update': {
      const thesisId = payload.thesisId == null ? '' : String(payload.thesisId).trim()
      if (!thesisId || thesisId.length > 80) throw new Error('更新论点需要有效的论点 ID')
      return { thesisId, patch: validateThesisPatch(payload.patch) }
    }
    case 'journal_update': {
      const entryId = parseEntryId(payload.entryId)
      if (entryId == null) throw new Error('更新日志需要有效的记录 ID')
      if (typeof payload.outcomeNote !== 'string') throw new Error('更新日志需要 outcomeNote 文本')
      const outcomeNote = payload.outcomeNote.trim()
      if (outcomeNote.length > 500) throw new Error('复盘备注最多 500 字')
      return { entryId, outcomeNote }
    }
    case 'research_watch_add':
      // 返回归一化后的白名单字段，模型多传的键不会进入确认卡或执行层。
      return { ...validateResearchWatchRule(payload) }
    case 'research_watch_remove': {
      const watchId = payload.watchId == null ? '' : String(payload.watchId).trim()
      if (!watchId || watchId.length > 80) throw new Error('删除值守需要有效的规则 ID')
      return { watchId }
    }
    case 'research_play_add': {
      const template = String(payload.template || '') as ResearchPlayTemplate
      if (!RESEARCH_PLAY_TEMPLATES.includes(template)) {
        throw new Error('研究模板无效；可选：个股季度跟踪（symbol_track）、行业事件追踪（industry_event）')
      }
      const code = payload.code == null ? '' : String(payload.code).trim()
      if (code.length > 20) throw new Error('股票代码无效')
      const industry = payload.industry == null ? '' : String(payload.industry).trim()
      if (industry.length > 40) throw new Error('行业名称最多 40 字')
      const focus = payload.focus == null ? '' : String(payload.focus).trim()
      if (focus.length > 120) throw new Error('补充关注最多 120 字')
      if (template === 'symbol_track' && !code) throw new Error('个股跟踪需要股票代码')
      if (template === 'industry_event' && !industry) throw new Error('行业事件追踪需要行业名称')
      return {
        template,
        ...(code ? { code } : {}),
        ...(industry ? { industry } : {}),
        ...(focus ? { focus } : {}),
      }
    }
  }
}

/**
 * 提案阶段补齐展示信息并提前检查目标：确认卡要可读，注定失败的动作不应进队列。
 * 执行时会再校验一次，防止确认前目标被删除或修改。
 */
async function preparePanelAction(
  type: AgentActionType,
  payload: Record<string, unknown>,
  userId?: number | null,
): Promise<Record<string, unknown>> {
  const db = await getDb()
  switch (type) {
    case 'watchlist_add': {
      let code = str(payload.code)
      const requestedName = str(payload.name)
      if (!code && requestedName) {
        const direct = normalizeCode(requestedName)
        if (direct) {
          code = direct
        } else {
          const resolved = await resolveSymbolName(requestedName)
          if (!resolved) {
            throw new Error(`未找到「${requestedName}」，请用 search_symbols 确认名称或改用股票代码`)
          }
          if (Array.isArray(resolved)) {
            const options = resolved.slice(0, 5).map((item) => `${item.code} ${item.name}`).join('、')
            throw new Error(`「${requestedName}」匹配到多只标的：${options}；请让用户用代码确认`)
          }
          code = resolved.code
        }
      }
      const name = await lookupSymbolName(code)
      return {
        code,
        ...(name ? { name } : {}),
        ...(str(payload.note) ? { note: str(payload.note) } : {}),
      }
    }
    case 'watchlist_remove':
    case 'watchlist_note': {
      const code = str(payload.code)
      if (!(await findWatchlistItem(code))) throw new Error('该股票不在自选中')
      const name = await lookupSymbolName(code)
      return { ...payload, ...(name ? { name } : {}) }
    }
    case 'thesis_update': {
      const thesisId = str(payload.thesisId)
      if (thesisId.startsWith(DEMO_THESIS_ID_PREFIX)) throw new Error('示例论点只读')
      const row = (await db.execute({ sql: 'SELECT title FROM theses WHERE id = ?', args: [thesisId] })).rows[0]
      if (!row) throw new Error('研究论点不存在')
      return { ...payload, label: str(row.title).slice(0, 80) }
    }
    case 'journal_update': {
      const entryId = parseEntryId(payload.entryId)
      if (entryId == null) throw new Error('研究日志不存在')
      const row = (await db.execute({
        sql: 'SELECT entry_date, code, reason FROM journal_entries WHERE id = ?',
        args: [entryId],
      })).rows[0]
      if (!row) throw new Error('研究日志不存在')
      if (str(row.reason).startsWith(DEMO_JOURNAL_PREFIX)) throw new Error('示例日志只读')
      const label = `${str(row.entry_date)}${row.code ? ` ${str(row.code)}` : ''}`
      return { ...payload, ...(label ? { label } : {}) }
    }
    case 'research_watch_add':
      return { ...payload, label: str(payload.name) }
    case 'research_watch_remove': {
      const watch = await getResearchWatch(str(payload.watchId), userId)
      if (!watch) throw new Error('研究值守规则不存在或无权访问')
      return { ...payload, name: watch.name, label: watch.name }
    }
    case 'research_play_add': {
      // 生成计划会校验标的/行业已收录；确认卡直接展示问题清单与预算。
      const plan = await buildResearchPlan(payload)
      return { ...payload, title: plan.title, questions: plan.questions, estimate: plan.estimate, label: plan.title }
    }
    default:
      return payload
  }
}

export async function proposeAgentAction(input: {
  type: AgentActionType
  payload: Record<string, unknown>
  sessionId?: string | null
  turnId?: string | null
  userId?: number | null
}): Promise<AgentActionView> {
  let payload = validateActionPayload(input.type, input.payload)
  // 通知标题必须有可读名称：事件线程 id 无法辨认，提案时补出线程标题。
  if (input.type === 'watch_event' && !payload.title && payload.eventId) {
    const threadId = Number(payload.eventId)
    if (Number.isFinite(threadId)) {
      const thread = await getEventThreadById(threadId).catch(() => null)
      if (thread?.title) payload.title = String(thread.title).slice(0, 200)
    }
  }
  payload = await preparePanelAction(input.type, payload, input.userId)
  const db = await getDb()
  const payloadJson = canonicalJson(payload)
  const owner = input.userId == null ? 'user_id IS NULL' : 'user_id = ?'
  const existing = await db.execute({
    sql: `SELECT * FROM agent_action WHERE type = ? AND payload_json = ? AND status = 'proposed'
          AND ${owner}
          AND (expires_at IS NULL OR julianday(expires_at) >= julianday('now'))
          ORDER BY created_at DESC LIMIT 1`,
    args: input.userId == null ? [input.type, payloadJson] : [input.type, payloadJson, input.userId],
  })
  if (existing.rows[0]) return mapAction(existing.rows[0] as unknown as Row)

  const id = crypto.randomUUID()
  const now = new Date()
  const expires = new Date(now.getTime() + ACTION_TTL_HOURS * 3600_000)
  await db.execute({
    sql: `INSERT INTO agent_action
            (id, session_id, turn_id, type, payload_json, status, created_at, expires_at, user_id)
          VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?)`,
    args: [
      id,
      input.sessionId ?? null,
      input.turnId ?? null,
      input.type,
      payloadJson,
      now.toISOString(),
      expires.toISOString(),
      input.userId ?? null,
    ],
  })
  return (await getAgentAction(id, input.userId)) as AgentActionView
}

export async function getAgentAction(id: string, userId?: number | null): Promise<AgentActionView | null> {
  const db = await getDb()
  const scoped = userId != null
  const res = await db.execute({
    sql: `SELECT * FROM agent_action WHERE id = ?${scoped ? ' AND (user_id = ? OR user_id IS NULL)' : ''}`,
    args: scoped ? [id, userId] : [id],
  })
  return res.rows[0] ? mapAction(res.rows[0] as unknown as Row) : null
}

export async function listAgentActions(opts: {
  status?: string
  limit?: number
  userId?: number | null
} = {}): Promise<AgentActionView[]> {
  const db = await getDb()
  await db.execute({
    sql: `UPDATE agent_action SET status = 'expired', resolved_at = ?
          WHERE status = 'proposed' AND expires_at IS NOT NULL AND julianday(expires_at) < julianday('now')`,
    args: [new Date().toISOString()],
  })
  const limit = Math.max(1, Math.min(100, opts.limit ?? 30))
  const scoped = opts.userId != null
  const where: string[] = []
  const args: unknown[] = []
  if (scoped) {
    where.push('(user_id = ? OR user_id IS NULL)')
    args.push(opts.userId)
  }
  if (opts.status) {
    where.push('status = ?')
    args.push(opts.status)
  }
  const res = await db.execute({
    sql: `SELECT * FROM agent_action ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY created_at DESC LIMIT ?`,
    args: [...args, limit],
  })
  return (res.rows as unknown as Row[]).map(mapAction)
}

/** 摘要通知是辅助信息：写通知失败不能让已落库的编辑变成“执行失败”。 */
async function notifyAction(
  action: AgentActionView,
  input: { title: string; body?: string | null; deepLink: string },
): Promise<void> {
  try {
    await createNotification({
      id: `agent-action:${action.id}`,
      kind: 'agent_action',
      severity: 'info',
      title: input.title.slice(0, 200),
      body: input.body ? input.body.slice(0, 1000) : null,
      deepLink: input.deepLink,
    })
  } catch (err) {
    console.error('[agent/action] notify', err instanceof Error ? err.message : err)
  }
}

async function executeAction(action: AgentActionView): Promise<Record<string, unknown>> {
  const payload = action.payload
  switch (action.type) {
    case 'watch_event': {
      const code = str(payload.code)
      // eventId 是内部编号，不能拿来当展示名。
      const title = str(payload.title) || code || '自选事件'
      const note = str(payload.note).trim()
      if (code) {
        // 传 null 而不是兜底文案：空备注不能盖掉用户已写的备注。
        await upsertWatchlistItem({
          code,
          note: note || null,
          fallbackNote: note ? undefined : `来自研究 Agent：${title}`,
        })
      }
      await notifyAction(action, {
        title: `已关注：${title}`,
        body: note || '研究 Agent 提议的关注项已确认，后续可在自选与持仓查看。',
        deepLink: '/watchlist',
      })
      return { watched: true, code: code || null, eventId: str(payload.eventId) || null }
    }
    case 'create_task': {
      const task = await enqueueTask({
        type: payload.type as TaskType,
        params: sanitizeParams(payload.params),
      })
      if (task.status === 'queued') scheduleTaskDrain()
      return { taskId: task.id, status: task.status, type: task.type }
    }
    case 'pin_project': {
      const item = await addProjectItem({
        projectId: str(payload.projectId),
        kind: str(payload.kind) as ProjectItemKind,
        refId: str(payload.refId),
        title: str(payload.title) || undefined,
        note: str(payload.note) || undefined,
        userId: action.userId ?? null,
      })
      if (!item) throw new Error('研究项目不存在')
      return { pinned: true, projectId: str(payload.projectId), item }
    }
    case 'save_memory': {
      const memory = await upsertAgentMemory({
        scope: str(payload.scope, 'user') as MemoryScope,
        key: str(payload.key),
        value: str(payload.value),
        projectId: str(payload.projectId) || null,
        confidence: typeof payload.confidence === 'number' ? payload.confidence : undefined,
        sourceSessionId: action.sessionId ?? null,
        userId: action.userId ?? null,
      })
      return { memoryId: memory.id, scope: memory.scope, key: memory.key }
    }
    case 'watchlist_add': {
      const code = str(payload.code)
      if (!code) throw new Error('缺少股票代码')
      const name = str(payload.name)
      const note = str(payload.note).trim()
      // 不传 note 时保留用户已写的备注；显式 note 才覆盖。
      const { existed } = await upsertWatchlistItem({ code, note: note || null })
      const label = name ? `${code} ${name}` : code
      await notifyAction(action, {
        title: existed
          ? (note ? `已更新自选备注：${label}` : `自选已包含：${label}`)
          : `已加入自选：${label}`,
        body: note
          ? `备注：${note}`
          : (existed ? '该股票原本已在自选中，未覆盖原备注。' : '研究 Agent 提议的自选变更已确认。'),
        deepLink: '/watchlist',
      })
      return { added: !existed, existed, code, name: name || null, note: note || null }
    }
    case 'watchlist_remove': {
      const code = str(payload.code)
      // 目标已不在自选是用户期望的终态：重复确认不应报错。
      const { removed, previousNote } = await removeWatchlistItem(code)
      const name = str(payload.name)
      const label = name ? `${code} ${name}` : code
      await notifyAction(action, {
        title: `已移出自选：${label}`,
        body: removed
          ? (previousNote ? `原备注：${previousNote}` : '研究 Agent 提议的移出自选已确认。')
          : '该股票已不在自选中。',
        deepLink: '/watchlist',
      })
      return { removed, code, name: name || null, previousNote }
    }
    case 'watchlist_note': {
      const code = str(payload.code)
      const note = str(payload.note).trim()
      const existing = await findWatchlistItem(code)
      if (!existing) throw new Error('该股票不在自选中')
      const db = await getDb()
      await db.execute({ sql: 'UPDATE watchlist_items SET note = ? WHERE code = ?', args: [note || null, existing.code] })
      const name = str(payload.name)
      const label = name ? `${code} ${name}` : code
      await notifyAction(action, {
        title: note ? `已更新自选备注：${label}` : `已清除自选备注：${label}`,
        body: note ? `新备注：${note}` : '该自选备注已清空。',
        deepLink: '/watchlist',
      })
      return { updated: true, code, name: name || null, previousNote: existing.note, note: note || null }
    }
    case 'thesis_update': {
      const thesisId = str(payload.thesisId)
      if (thesisId.startsWith(DEMO_THESIS_ID_PREFIX)) throw new Error('示例论点只读')
      // 字段名会拼进 SET，执行时再走一次白名单，不能只依赖提案时的校验。
      const patch = validateThesisPatch(payload.patch)
      const db = await getDb()
      const currentRes = await db.execute({ sql: 'SELECT * FROM theses WHERE id = ?', args: [thesisId] })
      const current = currentRes.rows[0] as unknown as Row | undefined
      if (!current) throw new Error('研究论点不存在')
      const next: Record<string, string | string[]> = {
        code: patch.code === undefined ? str(current.code) : str(patch.code),
        title: patch.title === undefined ? str(current.title) : str(patch.title),
        claim: patch.claim === undefined ? str(current.claim) : str(patch.claim),
        horizon: patch.horizon === undefined ? str(current.horizon) : str(patch.horizon),
        status: patch.status === undefined ? str(current.status) : str(patch.status),
        confidence: patch.confidence === undefined ? str(current.confidence) : str(patch.confidence),
        invalidation: patch.invalidation === undefined
          ? parseJson<string[]>(current.invalidation_json, [])
          : patch.invalidation as string[],
      }
      const normalizedCode = normalizeCode(next.code)
      if (!normalizedCode) throw new Error('论点代码无效')
      next.code = normalizedCode
      // 单字段合法不代表合并后合法，按最终值再跑一次论点校验。
      const invalidations = Array.isArray(next.invalidation) ? next.invalidation : []
      const validation = validateThesis({
        title: str(next.title),
        claim: str(next.claim),
        invalidation: invalidations,
      })
      if (!validation.ok) {
        const first = validation.issues.find((item) => item.severity === 'fail')
        throw new Error(`论点未通过校验：${first ? first.message : '内容不完整'}`)
      }
      // 与 /api/cockpit/theses 同口径：这两个限制没写进 validateThesis。
      const horizon = str(next.horizon).trim()
      if (!horizon || horizon.length > 40) throw new Error('时间范围需为 1–40 字')
      if (invalidations.length > 10) throw new Error('失效条件需为 1–10 条')
      if (!(THESIS_STATUSES as readonly string[]).includes(str(next.status))) throw new Error('论点状态无效')
      if (!(CONFIDENCE_LABELS as readonly string[]).includes(str(next.confidence))) throw new Error('论点置信度无效')

      const sets: string[] = []
      const args: unknown[] = []
      const previous: Record<string, unknown> = {}
      for (const key of Object.keys(patch)) {
        if (key === 'invalidation') {
          sets.push('invalidation_json = ?')
          args.push(JSON.stringify(next.invalidation))
          previous.invalidation = parseJson<string[]>(current.invalidation_json, [])
        } else {
          sets.push(`${key} = ?`)
          args.push(next[key])
          previous[key] = current[key] == null ? null : String(current[key])
        }
      }
      sets.push('updated_at = ?')
      args.push(new Date().toISOString())
      args.push(thesisId)
      await db.execute({ sql: `UPDATE theses SET ${sets.join(', ')} WHERE id = ?`, args })

      const summary = Object.keys(patch).map((key) => {
        if (key === 'status') return `状态→${thesisStatusLabel(str(next.status))}`
        if (key === 'confidence') return `置信度→${str(next.confidence)}`
        if (key === 'code') return `代码→${str(next.code)}`
        if (key === 'title') return `标题→${str(next.title)}`
        if (key === 'horizon') return `期限→${str(next.horizon)}`
        return `${THESIS_FIELD_LABELS[key] || key}已更新`
      }).join('；')
      await notifyAction(action, {
        title: `已更新研究论点：${str(current.title)}`,
        body: summary,
        deepLink: '/agent?tab=research',
      })
      return { updated: true, thesisId, label: str(current.title), fields: Object.keys(patch), previous }
    }
    case 'journal_update': {
      const entryId = parseEntryId(payload.entryId)
      if (entryId == null) throw new Error('研究日志不存在')
      const outcomeNote = str(payload.outcomeNote).trim()
      const db = await getDb()
      const row = (await db.execute({
        sql: 'SELECT entry_date, code, reason, outcome_note FROM journal_entries WHERE id = ?',
        args: [entryId],
      })).rows[0]
      if (!row) throw new Error('研究日志不存在')
      if (str(row.reason).startsWith(DEMO_JOURNAL_PREFIX)) throw new Error('示例日志只读')
      const previousNote = row.outcome_note == null ? null : String(row.outcome_note)
      await db.execute({
        sql: 'UPDATE journal_entries SET outcome_note = ? WHERE id = ?',
        args: [outcomeNote || null, entryId],
      })
      const label = `${str(row.entry_date)}${row.code ? ` ${str(row.code)}` : ''}`
      await notifyAction(action, {
        title: outcomeNote ? `已更新研究日志复盘：${label}` : `已清除研究日志复盘：${label}`,
        body: outcomeNote ? `复盘：${outcomeNote.slice(0, 300)}` : '已清除该条日志的复盘备注。',
        deepLink: '/agent?tab=research',
      })
      return { updated: true, entryId, label, previousNote, outcomeNote: outcomeNote || null }
    }
    case 'research_watch_add': {
      // 执行时再校验一次，确认卡与执行之间规则可能已被改动或篡改。
      const watch = await createResearchWatch(validateResearchWatchRule(payload), action.userId ?? null)
      const trigger = WATCH_TRIGGER_LABELS[watch.triggerType] || watch.triggerType
      const scope = watch.codes.length
        ? watch.codes.slice(0, 3).join('、') + (watch.codes.length > 3 ? ' 等' : '')
        : watch.keywords.slice(0, 3).join('、')
      await notifyAction(action, {
        title: `已创建研究值守：${watch.name}`,
        body: `触发方式：${trigger}${scope ? `；范围：${scope}` : ''}`,
        deepLink: '/agent?tab=research',
      })
      return { watchId: watch.id, name: watch.name, triggerType: watch.triggerType }
    }
    case 'research_watch_remove': {
      const watchId = str(payload.watchId)
      const name = str(payload.name)
      // 目标已不存在是用户期望的终态，重复确认不报错。
      const removed = await deleteResearchWatch(watchId, action.userId ?? null)
      await notifyAction(action, {
        title: `已删除研究值守：${name || '该规则'}`,
        body: removed ? '研究值守规则已删除。' : '该值守规则已不存在。',
        deepLink: '/agent?tab=research',
      })
      return { removed, watchId, name: name || null }
    }
    case 'research_play_add': {
      // 执行时重新生成计划：只认模板/标的/关注点，不信任确认卡里的派生字段。
      const { plan, investigation, created } = await createResearchPlay(payload)
      let taskId: string | null = null
      if (created && investigation.status === 'queued') {
        const task = await enqueueTask({
          type: 'desk_investigation',
          params: { investigationId: investigation.id },
        })
        if (task.status === 'queued' || task.status === 'running') scheduleTaskDrain()
        taskId = task.id
      }
      await notifyAction(action, {
        title: `已开始研究任务：${plan.title}`,
        body: created
          ? `问题 ${plan.questions.length} 条；执行最多 ${plan.estimate.maxTurns} 轮工具调用、${plan.estimate.timeoutSeconds} 秒，结论需逐条回答计划问题。`
          : '今天已有相同目标与关注点的研究任务，直接沿用已有记录。',
        deepLink: '/agent?tab=research',
      })
      return {
        investigationId: investigation.id,
        taskId,
        created,
        title: plan.title,
        status: investigation.status,
      }
    }
  }
}

/** 确认后才执行；先条件更新抢占，避免双击或并发确认重复执行。 */
export async function resolveAgentAction(
  id: string,
  decision: 'confirm' | 'reject',
  userId?: number | null,
): Promise<AgentActionView | null> {
  const db = await getDb()
  const current = await getAgentAction(id, userId)
  if (!current) return null
  if (current.status !== 'proposed') return current

  const now = new Date().toISOString()
  if (decision === 'reject') {
    await db.execute({
      sql: "UPDATE agent_action SET status = 'rejected', resolved_at = ? WHERE id = ? AND status = 'proposed'",
      args: [now, id],
    })
    return getAgentAction(id, userId)
  }

  const claimed = await db.execute({
    sql: `UPDATE agent_action SET status = 'confirmed', resolved_at = ?
          WHERE id = ? AND status = 'proposed'
            AND (expires_at IS NULL OR julianday(expires_at) >= julianday('now'))`,
    args: [now, id],
  })
  if (claimed.rowsAffected === 0) {
    await db.execute({
      sql: "UPDATE agent_action SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'proposed'",
      args: [now, id],
    })
    return getAgentAction(id, userId)
  }

  try {
    const result = await executeAction(current)
    await db.execute({
      sql: "UPDATE agent_action SET result_json = ? WHERE id = ?",
      args: [JSON.stringify(result), id],
    })
    return getAgentAction(id, userId)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await db.execute({
      sql: "UPDATE agent_action SET status = 'failed', error_message = ? WHERE id = ?",
      args: [sanitizeErrorMessage(message).slice(0, 500), id],
    })
    return getAgentAction(id, userId)
  }
}
