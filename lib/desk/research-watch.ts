/**
 * 研究值守：用户定义“什么消息/多大波动/哪条预警值得提醒”，扫描完全确定性，
 * 不调模型；命中按 (watch_id, trigger_key) 去重，通知受冷却与每日上限约束。
 */
import crypto from 'crypto'
import { getDb } from '../db'
import { createNotification } from '../cockpit/notifications'
import { normalizeCode } from '../cockpit/codes'
import type {
  ResearchWatchHitView,
  ResearchWatchTrigger,
  ResearchWatchView,
} from '../cockpit/types'

type Row = Record<string, unknown>

const TRIGGERS: ResearchWatchTrigger[] = ['news', 'price', 'alert']
const MAX_CODES = 20
const MAX_KEYWORDS = 10
const MAX_NAME = 40
const NEW_WATCH_LOOKBACK_MS = 24 * 3600_000
const MAX_LOOKBACK_MS = 7 * 86400_000
const SEVERITY_LABELS: Record<string, string> = {
  info: '提示',
  watch: '关注',
  important: '重要',
  critical: '紧急',
}

export interface ResearchWatchInput {
  name?: unknown
  codes?: unknown
  keywords?: unknown
  triggerType?: unknown
  thresholdPct?: unknown
  cooldownMinutes?: unknown
  dailyLimit?: unknown
  enabled?: unknown
}

export interface ResearchWatchScanResult {
  scanned: number
  hits: ResearchWatchHitView[]
  notified: number
  skipped: Array<{ watchId: string; reason: string }>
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

function toIso(value: unknown): string | undefined {
  const text = str(value)
  return text || undefined
}

function normalizeCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const codes: string[] = []
  for (const item of value.slice(0, MAX_CODES * 2)) {
    const code = normalizeCode(item)
    if (!code) throw new Error('代码格式无效，请使用 6 位代码或带交易所后缀')
    if (code.includes('.') && !/^\d{6}\.(SH|SZ|BJ)$/.test(code)) throw new Error('代码格式无效')
    if (!codes.includes(code)) codes.push(code)
    if (codes.length > MAX_CODES) throw new Error(`最多监控 ${MAX_CODES} 只标的`)
  }
  return codes
}

function normalizeKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const keywords: string[] = []
  for (const item of value.slice(0, MAX_KEYWORDS * 2)) {
    if (typeof item !== 'string') throw new Error('关键词需为文本')
    const keyword = item.trim()
    if (!keyword) continue
    if (keyword.length > 20) throw new Error('单个关键词最多 20 字')
    if (!keywords.includes(keyword)) keywords.push(keyword)
    if (keywords.length > MAX_KEYWORDS) throw new Error(`最多 ${MAX_KEYWORDS} 个关键词`)
  }
  return keywords
}

function normalizeName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name) throw new Error('值守规则需要名称')
  if (name.length > MAX_NAME) throw new Error(`名称最多 ${MAX_NAME} 字`)
  return name
}

function normalizeTrigger(value: unknown, fallback?: ResearchWatchTrigger): ResearchWatchTrigger {
  const trigger = str(value, fallback || '')
  if (!(TRIGGERS as string[]).includes(trigger)) throw new Error('触发类型应为新闻、价格或预警')
  return trigger as ResearchWatchTrigger
}

function normalizeInt(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${label}需在 ${min}–${max} 之间`)
  return n
}

function normalizeThreshold(value: unknown, trigger: ResearchWatchTrigger, fallback?: number | null): number | null {
  if (trigger !== 'price') return null
  if (value === undefined || value === null || value === '') {
    return fallback ?? 3
  }
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > 30) throw new Error('价格阈值需在 0–30% 之间')
  return Math.round(n * 100) / 100
}

function validateRule(input: {
  name: string
  codes: string[]
  keywords: string[]
  triggerType: ResearchWatchTrigger
  thresholdPct: number | null
}): void {
  if (input.codes.length === 0 && input.keywords.length === 0) {
    throw new Error('至少需要一个监控代码或关键词')
  }
  if (input.triggerType === 'price' && input.codes.length === 0) {
    throw new Error('价格监控需要至少一个代码')
  }
  if (input.triggerType === 'price' && input.thresholdPct == null) {
    throw new Error('价格监控需要涨跌幅阈值')
  }
}

function mapHit(row: Row): ResearchWatchHitView {
  return {
    id: str(row.id),
    watchId: str(row.watch_id),
    triggerKind: str(row.trigger_kind) as ResearchWatchTrigger,
    title: str(row.title),
    detail: str(row.detail),
    refs: parseJson<Record<string, unknown> | null>(row.refs_json, null),
    createdAt: str(row.created_at),
    notifiedAt: toIso(row.notified_at),
  }
}

async function loadHits(db, watchId: string, limit = 5): Promise<ResearchWatchHitView[]> {
  const res = await db.execute({
    sql: `SELECT * FROM research_watch_hit WHERE watch_id = ?
          ORDER BY created_at DESC LIMIT ?`,
    args: [watchId, Math.max(1, Math.min(20, limit))],
  })
  return (res.rows as unknown as Row[]).map(mapHit)
}

function mapWatch(row: Row, hits: ResearchWatchHitView[] = []): ResearchWatchView {
  return {
    id: str(row.id),
    name: str(row.name),
    codes: parseJson<string[]>(row.codes_json, []),
    keywords: parseJson<string[]>(row.keywords_json, []),
    triggerType: str(row.trigger_type) as ResearchWatchTrigger,
    thresholdPct: row.threshold_pct == null ? null : Number(row.threshold_pct),
    cooldownMinutes: Number(row.cooldown_minutes || 720),
    dailyLimit: Number(row.daily_limit || 3),
    enabled: Number(row.enabled) === 1,
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    lastScanAt: toIso(row.last_scan_at),
    lastHitAt: toIso(row.last_hit_at),
    recentHits: hits,
  }
}

function scopeClause(userId?: number | null): { sql: string; args: unknown[] } {
  return userId == null
    ? { sql: 'user_id IS NULL', args: [] }
    : { sql: '(user_id = ? OR user_id IS NULL)', args: [userId] }
}

export async function listResearchWatches(options: {
  userId?: number | null
  includeHits?: boolean
  limit?: number
} = {}): Promise<ResearchWatchView[]> {
  const db = await getDb()
  const scope = scopeClause(options.userId)
  const limit = Math.max(1, Math.min(100, options.limit ?? 50))
  const res = await db.execute({
    sql: `SELECT * FROM research_watch WHERE ${scope.sql}
          ORDER BY enabled DESC, updated_at DESC LIMIT ?`,
    args: [...scope.args, limit],
  })
  const watches = (res.rows as unknown as Row[]).map((row) => mapWatch(row))
  if (options.includeHits === false) return watches
  return Promise.all(watches.map(async (watch) => ({
    ...watch,
    recentHits: await loadHits(db, watch.id),
  })))
}

export async function getResearchWatch(id: string, userId?: number | null): Promise<ResearchWatchView | null> {
  const db = await getDb()
  const scope = scopeClause(userId)
  const res = await db.execute({
    sql: `SELECT * FROM research_watch WHERE id = ? AND ${scope.sql}`,
    args: [id, ...scope.args],
  })
  if (!res.rows[0]) return null
  const watch = mapWatch(res.rows[0] as unknown as Row)
  watch.recentHits = await loadHits(db, id)
  return watch
}

export interface ResearchWatchRule {
  name: string
  codes: string[]
  keywords: string[]
  triggerType: ResearchWatchTrigger
  thresholdPct: number | null
  cooldownMinutes: number
  dailyLimit: number
}

/** 纯校验 + 白名单归一化，提案阶段即可调用；不碰数据库。 */
export function validateResearchWatchRule(input: ResearchWatchInput): ResearchWatchRule {
  const triggerType = normalizeTrigger(input.triggerType)
  const rule = {
    name: normalizeName(input.name),
    codes: normalizeCodes(input.codes),
    keywords: normalizeKeywords(input.keywords),
    triggerType,
    thresholdPct: normalizeThreshold(input.thresholdPct, triggerType),
    cooldownMinutes: normalizeInt(input.cooldownMinutes, 720, 5, 10080, '冷却时间（分钟）'),
    dailyLimit: normalizeInt(input.dailyLimit, 3, 1, 20, '每日提醒上限'),
  }
  validateRule(rule)
  return rule
}

export async function createResearchWatch(
  input: ResearchWatchInput,
  userId?: number | null,
  now = new Date(),
): Promise<ResearchWatchView> {
  const rule = validateResearchWatchRule(input)
  const nowIso = now.toISOString()
  const db = await getDb()
  const id = crypto.randomUUID()
  await db.execute({
    sql: `INSERT INTO research_watch
          (id, name, codes_json, keywords_json, trigger_type, threshold_pct,
           cooldown_minutes, daily_limit, enabled, user_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    args: [
      id,
      rule.name,
      JSON.stringify(rule.codes),
      JSON.stringify(rule.keywords),
      rule.triggerType,
      rule.thresholdPct,
      rule.cooldownMinutes,
      rule.dailyLimit,
      userId ?? null,
      nowIso,
      nowIso,
    ],
  })
  return (await getResearchWatch(id, userId)) as ResearchWatchView
}

export async function updateResearchWatch(
  id: string,
  patch: ResearchWatchInput,
  userId?: number | null,
  now = new Date(),
): Promise<ResearchWatchView | null> {
  const current = await getResearchWatch(id, userId)
  if (!current) return null
  const triggerType = patch.triggerType === undefined
    ? current.triggerType
    : normalizeTrigger(patch.triggerType)
  const rule = {
    name: patch.name === undefined ? current.name : normalizeName(patch.name),
    codes: patch.codes === undefined ? current.codes : normalizeCodes(patch.codes),
    keywords: patch.keywords === undefined ? current.keywords : normalizeKeywords(patch.keywords),
    triggerType,
    thresholdPct: normalizeThreshold(patch.thresholdPct, triggerType, current.thresholdPct),
  }
  validateRule(rule)
  const db = await getDb()
  await db.execute({
    sql: `UPDATE research_watch
          SET name = ?, codes_json = ?, keywords_json = ?, trigger_type = ?, threshold_pct = ?,
              cooldown_minutes = ?, daily_limit = ?, enabled = ?, updated_at = ?
          WHERE id = ?`,
    args: [
      rule.name,
      JSON.stringify(rule.codes),
      JSON.stringify(rule.keywords),
      rule.triggerType,
      rule.thresholdPct,
      normalizeInt(patch.cooldownMinutes, current.cooldownMinutes, 5, 10080, '冷却时间（分钟）'),
      normalizeInt(patch.dailyLimit, current.dailyLimit, 1, 20, '每日提醒上限'),
      patch.enabled === undefined
        ? (current.enabled ? 1 : 0)
        : (patch.enabled === true || patch.enabled === 1 ? 1 : 0),
      now.toISOString(),
      id,
    ],
  })
  return getResearchWatch(id, userId)
}

export async function deleteResearchWatch(id: string, userId?: number | null): Promise<boolean> {
  const current = await getResearchWatch(id, userId)
  if (!current) return false
  const db = await getDb()
  await db.execute({ sql: 'DELETE FROM research_watch_hit WHERE watch_id = ?', args: [id] })
  const res = await db.execute({ sql: 'DELETE FROM research_watch WHERE id = ?', args: [id] })
  return Number(res.rowsAffected) > 0
}

function matchText(haystack: string, needle: string): boolean {
  return Boolean(needle) && haystack.toLowerCase().includes(needle.toLowerCase())
}

async function scanNews(db, watch: ResearchWatchView, since: string, now: Date): Promise<Array<Omit<ResearchWatchHitView, 'id' | 'watchId'>>> {
  if (watch.keywords.length === 0 && watch.codes.length === 0) return []
  const res = await db.execute({
    sql: `SELECT n.id AS news_id, n.title, n.content, n.published_at, n.source, n.docurl,
                 a.summary, a.companies, a.industries, a.signal_score
          FROM news_archive n LEFT JOIN analysis_result a ON a.news_id = n.id
          WHERE n.published_at >= ? ORDER BY n.published_at DESC LIMIT 300`,
    args: [since],
  })
  const hits: Array<Omit<ResearchWatchHitView, 'id' | 'watchId'>> = []
  for (const row of res.rows as unknown as Row[]) {
    const title = str(row.title)
    const content = str(row.content).slice(0, 2000)
    const summary = str(row.summary)
    const companies = str(row.companies)
    const industries = str(row.industries)
    const body = [title, summary, content, companies, industries].join(' ')
    const keyword = watch.keywords.find((item) => matchText(body, item))
    const code = watch.codes.find((item) => body.includes(item) || body.includes(item.slice(0, 6)))
    if (!keyword && !code) continue
    const published = str(row.published_at)
    const matched = [keyword ? `关键词「${keyword}」` : '', code ? `代码 ${code}` : ''].filter(Boolean).join('、')
    hits.push({
      triggerKind: 'news',
      title: title.slice(0, 120) || '新闻命中',
      detail: `${matched}：${summary || content.slice(0, 160)}`,
      refs: {
        newsId: str(row.news_id),
        url: str(row.docurl) || undefined,
        source: str(row.source),
        publishedAt: published,
        signalScore: row.signal_score == null ? undefined : Number(row.signal_score),
      },
      createdAt: now.toISOString(),
    })
    if (hits.length >= 10) break
  }
  return hits
}

async function scanPrices(db, watch: ResearchWatchView, now: Date): Promise<Array<Omit<ResearchWatchHitView, 'id' | 'watchId'>>> {
  if (watch.thresholdPct == null) return []
  const hits: Array<Omit<ResearchWatchHitView, 'id' | 'watchId'>> = []
  for (const code of watch.codes.slice(0, MAX_CODES)) {
    const res = await db.execute({
      sql: `SELECT trade_date, close FROM market_bars
            WHERE code = ? AND adjust_type = 'raw' ORDER BY trade_date DESC LIMIT 2`,
      args: [code],
    })
    const bars = res.rows as unknown as Row[]
    if (bars.length < 2) continue
    const [latest, prev] = bars
    const close = Number(latest.close)
    const prevClose = Number(prev.close)
    if (!Number.isFinite(close) || !Number.isFinite(prevClose) || prevClose <= 0) continue
    const changePct = (close / prevClose - 1) * 100
    if (Math.abs(changePct) < watch.thresholdPct) continue
    const direction = changePct > 0 ? '上涨' : '下跌'
    hits.push({
      triggerKind: 'price',
      title: `${code} ${direction} ${Math.abs(changePct).toFixed(2)}%`,
      detail: `${str(latest.trade_date)} 收盘 ${close.toFixed(2)}，前收 ${prevClose.toFixed(2)}，超过阈值 ${watch.thresholdPct}%`,
      refs: {
        code,
        tradeDate: str(latest.trade_date),
        close,
        prevClose,
        changePct: Math.round(changePct * 100) / 100,
      },
      createdAt: now.toISOString(),
    })
  }
  return hits
}

async function scanAlerts(db, watch: ResearchWatchView, since: string, now: Date): Promise<Array<Omit<ResearchWatchHitView, 'id' | 'watchId'>>> {
  if (watch.codes.length === 0) return []
  const placeholders = watch.codes.map(() => '?').join(', ')
  const res = await db.execute({
    sql: `SELECT id, severity, title, summary, symbol_code, triggered_at FROM alerts
          WHERE triggered_at >= ? AND is_demo = 0 AND symbol_code IN (${placeholders})
          ORDER BY triggered_at DESC LIMIT 50`,
    args: [since, ...watch.codes],
  })
  return (res.rows as unknown as Row[]).map((row) => {
    const severity = str(row.severity)
    return {
      triggerKind: 'alert' as const,
      title: `预警·${SEVERITY_LABELS[severity] || severity}：${str(row.title).slice(0, 100)}`,
      detail: str(row.summary).slice(0, 300),
      refs: {
        alertId: str(row.id),
        code: str(row.symbol_code),
        severity,
        triggeredAt: str(row.triggered_at),
      },
      createdAt: now.toISOString(),
    }
  })
}

async function notificationAllowed(db, watch: ResearchWatchView, now: Date): Promise<boolean> {
  const dayStart = new Date(now.getTime() + 8 * 3600_000)
  const dayStartIso = new Date(Date.UTC(
    dayStart.getUTCFullYear(), dayStart.getUTCMonth(), dayStart.getUTCDate(),
  ) - 8 * 3600_000).toISOString()
  const res = await db.execute({
    sql: `SELECT COUNT(*) AS n, MAX(notified_at) AS last_at FROM research_watch_hit
          WHERE watch_id = ? AND notified_at IS NOT NULL AND notified_at >= ?`,
    args: [watch.id, dayStartIso],
  })
  const count = Number(res.rows[0]?.n || 0)
  if (count >= watch.dailyLimit) return false
  const lastAt = res.rows[0] ? str(res.rows[0].last_at) : ''
  if (lastAt && now.getTime() - new Date(lastAt).getTime() < watch.cooldownMinutes * 60_000) return false
  return true
}

async function scanOne(
  db,
  watch: ResearchWatchView,
  options: { notify: boolean; now: Date },
): Promise<{ hits: ResearchWatchHitView[]; notified: number }> {
  const since = watch.lastScanAt
    ? new Date(Math.max(new Date(watch.lastScanAt).getTime(), options.now.getTime() - MAX_LOOKBACK_MS)).toISOString()
    : new Date(options.now.getTime() - NEW_WATCH_LOOKBACK_MS).toISOString()
  const candidates: Array<Omit<ResearchWatchHitView, 'id' | 'watchId'>> = []
  if (watch.triggerType === 'news') {
    candidates.push(...await scanNews(db, watch, since, options.now))
  } else if (watch.triggerType === 'price') {
    candidates.push(...await scanPrices(db, watch, options.now))
  } else {
    candidates.push(...await scanAlerts(db, watch, since, options.now))
  }

  const hits: ResearchWatchHitView[] = []
  let notified = 0
  for (const candidate of candidates) {
    const triggerKey = candidate.triggerKind === 'news'
      ? `news:${str(candidate.refs?.newsId)}`
      : candidate.triggerKind === 'price'
        ? `price:${str(candidate.refs?.code)}:${str(candidate.refs?.tradeDate)}:${Number(candidate.refs?.changePct) > 0 ? 'up' : 'down'}`
        : `alert:${str(candidate.refs?.alertId)}`
    const id = crypto.randomUUID()
    const insert = await db.execute({
      sql: `INSERT INTO research_watch_hit
              (id, watch_id, trigger_key, trigger_kind, title, detail, refs_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(watch_id, trigger_key) DO NOTHING`,
      args: [
        id,
        watch.id,
        triggerKey,
        candidate.triggerKind,
        candidate.title,
        candidate.detail,
        JSON.stringify(candidate.refs || null),
        options.now.toISOString(),
      ],
    })
    if (Number(insert.rowsAffected) === 0) continue
    const hit: ResearchWatchHitView = {
      ...candidate,
      id,
      watchId: watch.id,
    }
    hits.push(hit)
    if (options.notify && await notificationAllowed(db, watch, options.now)) {
      try {
        await createNotification({
          id: `research-watch:${id}`,
          kind: 'research_watch',
          severity: watch.triggerType === 'alert' ? 'warn' : 'info',
          title: `研究值守：${watch.name}`.slice(0, 200),
          body: hit.title.slice(0, 1000),
          deepLink: '/agent?tab=research',
        })
        await db.execute({
          sql: 'UPDATE research_watch_hit SET notified_at = ? WHERE id = ?',
          args: [options.now.toISOString(), id],
        })
        hit.notifiedAt = options.now.toISOString()
        notified++
      } catch (err) {
        console.error('[research-watch] notify', err instanceof Error ? err.message : err)
      }
    }
  }

  await db.execute({
    sql: `UPDATE research_watch SET last_scan_at = ?,
          last_hit_at = CASE WHEN ? > 0 THEN ? ELSE last_hit_at END
          WHERE id = ?`,
    args: [options.now.toISOString(), hits.length, options.now.toISOString(), watch.id],
  })
  return { hits, notified }
}

/**
 * notify 只给定时任务用；工具内调用一律 false，避免模型反复扫描触发提醒。
 * id 传入时只扫这一条，否则扫该账号下所有启用规则。
 */
export async function scanResearchWatches(options: {
  id?: string
  userId?: number | null
  /** 定时任务跨账号扫描；工具/API 必须传 userId，不能越权。 */
  allUsers?: boolean
  notify?: boolean
  now?: Date
} = {}): Promise<ResearchWatchScanResult> {
  const db = await getDb()
  const now = options.now ?? new Date()
  const result: ResearchWatchScanResult = { scanned: 0, hits: [], notified: 0, skipped: [] }

  let watches: ResearchWatchView[]
  if (options.id) {
    if (options.allUsers) {
      const res = await db.execute({ sql: 'SELECT * FROM research_watch WHERE id = ?', args: [options.id] })
      watches = res.rows[0] ? [mapWatch(res.rows[0] as unknown as Row)] : []
    } else {
      const watch = await getResearchWatch(options.id, options.userId)
      watches = watch ? [watch] : []
    }
    if (watches.length === 0) result.skipped.push({ watchId: options.id, reason: '值守规则不存在' })
  } else if (options.allUsers) {
    const res = await db.execute({
      sql: 'SELECT * FROM research_watch WHERE enabled = 1 ORDER BY updated_at DESC LIMIT 100',
      args: [],
    })
    watches = (res.rows as unknown as Row[]).map((row) => mapWatch(row))
  } else {
    watches = await listResearchWatches({ userId: options.userId, includeHits: false, limit: 100 })
  }

  for (const watch of watches) {
    if (!watch.enabled) {
      result.skipped.push({ watchId: watch.id, reason: '规则已停用' })
      continue
    }
    result.scanned++
    const { hits, notified } = await scanOne(db, watch, { notify: options.notify === true, now })
    result.hits.push(...hits)
    result.notified += notified
  }
  return result
}
