import crypto from 'crypto'
import { getDb } from '../db'
import { isChinaMarketOpen } from '../china-calendar'
import { buildAndStoreDailyReport, PROMPT_VERSION, resolveDailyBriefDate } from './brief'
import { todayShanghai } from './format'
import { liveQuotesAvailable } from './live-mode'
import { shanghaiClock } from './market-hours'
import { getJournal, getLatestMarketDate, getPortfolio, getStockDetail, getTheses, getTodayPayload } from './repo'
import { createNotification } from './notifications'
import { answerBriefQuestion, llmConfigured } from './narrative'
import { archiveNews } from '../archive'
import { analyzeUnanalyzedNews, deepAnalyzeSignals, detectEventThreads } from '../analyze'
import {
  defaultBatchId,
  isJobFreshSince,
  isRecordedPipelineFailure,
  pipelineSkipReason,
  EVENT_THREADS_FRESH_MS,
  withPipelineRun,
} from '../pipeline'
import { fetchMarketData, marketCloseAt, runBacktest, saveMarketData } from '../market'
import { ingestMarket } from './sources/market'
import { ingestMargin } from './sources/margin'
import { ingestFreeSymbol } from './sources/free'
import { ingestAkshare } from './sources/akshare'
import { normalizeCode } from './codes'
import { ingestOfficialDocuments } from './sources/official'
import { refreshDesk } from '../desk/engine'
import { createInvestigation, listInvestigations, queueAutoInvestigations, runInvestigation } from '../desk/investigation'
import { runPaperAgentOutcomes, runPaperAgentPlan } from '../paper/agent'
import { runPaperIntraday } from '../paper/intraday'
import { AGENT_FAILURE_REASON } from '../paper/labels'
import { runThesisAudits } from '../desk/thesis-audit'
import { scanResearchWatches } from '../desk/research-watch'
import {
  runPaperCards,
  runPaperCutoff,
  runPaperDailyReview,
  runPaperEvaluateOutcomes,
  runPaperNavAndReconcile,
  runPaperPositionScan,
  runPaperPreopen,
  runPaperSettle,
  runPaperWeeklyReview,
  type PaperJobResult,
} from '../paper/jobs'
import { createDbBackup, isOpsSkipped, runRestoreDrill } from '../ops/backup'
import { sanitizeErrorMessage } from '../safe-json'
import type { TaskEvent, TaskLane, TaskRecord, TaskStatus, TaskType } from './types'
import { TASK_EVENT_TYPE_LABELS, TASK_LABEL, TASK_LANE_LABELS } from './task-labels'

export const TASK_TYPES: TaskType[] = [
  'news_pipeline',
  'market_snapshot',
  'daily_brief',
  'thesis_review',
  'ask',
  'weekly_review',
  'symbol_deep_dive',
  'market_ingest',
  'market_backfill',
  'akshare_ingest',
  'daily_close',
  'desk_tick',
  'desk_investigation',
  'paper_preopen_check',
  'paper_cutoff',
  'paper_settle',
  'paper_position_scan',
  'paper_reconcile',
  'paper_review_daily',
  'paper_cards_next_day',
  'paper_review_weekly',
  'paper_evaluate_outcomes',
  'paper_agent_plan',
  'paper_agent_outcomes',
  'paper_intraday',
  'thesis_audit',
  'research_watch_scan',
  'db_backup',
  'db_restore_drill',
]

/** 核心链路、交互研究与后台管线分 lane：深挖/新闻再慢也不阻塞收盘入库。 */
const INTERACTIVE_TYPES = new Set<TaskType>(['ask', 'symbol_deep_dive', 'desk_investigation'])
const BACKGROUND_TYPES = new Set<TaskType>([
  'news_pipeline',
  'market_snapshot',
  'thesis_audit',
  'research_watch_scan',
  'db_backup',
  'db_restore_drill',
])
const TASK_LANES: TaskLane[] = ['core', 'interactive', 'background']
const MAX_ATTEMPTS = 2
const LEASE_MS = 5 * 60 * 1000
const MODEL = 'deterministic'
/** 免费源整批入库有 60 只上限；补漏每轮最多补这么多，避免一次塞满队列。 */
const MAX_BACKFILLS_PER_SWEEP = 60

const SOURCE_LABEL: Record<string, string> = {
  tushare: 'Tushare',
  eastmoney: '东方财富',
  sina: '新浪财经',
  tencent: '腾讯财经',
  mixed: '免费源混合',
  akshare: 'AKShare 侧车',
}

export { TASK_EVENT_TYPE_LABELS, TASK_LABEL, TASK_LANE_LABELS } from './task-labels'

type Row = Record<string, unknown>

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

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`
}

function defaultIdempotencyKey(keyScope: string, params: Record<string, unknown>, dateParts: string[]): string {
  return crypto.createHash('sha256')
    .update(`${keyScope}|${stableStringify(params)}|${dateParts.join('|')}|${PROMPT_VERSION}|${MODEL}`)
    .digest('hex')
}

function mapTask(row: Row): TaskRecord {
  const rawLane = str(row.lane, 'core')
  const lane: TaskLane = rawLane === 'interactive' || rawLane === 'background' ? rawLane : 'core'
  return {
    id: str(row.id),
    type: str(row.type),
    lane,
    status: str(row.status) as TaskStatus,
    progress: num(row.progress),
    step: str(row.step) || undefined,
    params: parseJson<Record<string, unknown>>(row.params_json, {}),
    result: parseJson<Record<string, unknown> | null>(row.result_json, null),
    error: str(row.error_message) || null,
    createdAt: str(row.created_at),
    startedAt: str(row.started_at) || undefined,
    finishedAt: str(row.finished_at) || undefined,
    attempts: num(row.attempts),
    costMicros: num(row.cost_micros),
  }
}

async function appendTaskEvent(
  taskId: string,
  eventType: string,
  payload: Record<string, unknown> | null,
  dbClient?: Awaited<ReturnType<typeof getDb>>,
): Promise<void> {
  const db = dbClient || await getDb()
  await db.execute({
    sql: `INSERT INTO task_events (task_id, seq, event_type, payload_json, created_at)
          SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?
          FROM task_events WHERE task_id = ?`,
    args: [taskId, eventType, payload ? JSON.stringify(payload) : null, new Date().toISOString(), taskId],
  })
}

async function getTaskRow(id: string): Promise<Row | undefined> {
  const db = await getDb()
  const res = await db.execute({ sql: 'SELECT * FROM tasks WHERE id = ?', args: [id] })
  return res.rows[0] as unknown as Row | undefined
}

export async function getTask(id: string): Promise<TaskRecord | null> {
  const row = await getTaskRow(id)
  return row ? mapTask(row) : null
}

export async function listTasks(limit = 50): Promise<TaskRecord[]> {
  const db = await getDb()
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)))
  const res = await db.execute({
    sql: 'SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?',
    args: [safeLimit],
  })
  return (res.rows as unknown as Row[]).map(mapTask)
}

/** 轮询只取活跃摘要，避免每次 50 条完整结果 + 来源健康度。 */
export async function listActiveTasks(): Promise<TaskRecord[]> {
  const db = await getDb()
  const res = await db.execute({
    sql: `SELECT * FROM tasks WHERE status IN ('queued', 'running')
          ORDER BY created_at ASC, rowid ASC`,
    args: [],
  })
  return (res.rows as unknown as Row[]).map(mapTask)
}

export async function getTaskEvents(id: string, afterSeq = 0): Promise<TaskEvent[]> {
  const db = await getDb()
  const res = await db.execute({
    sql: `SELECT seq, event_type, payload_json, created_at FROM task_events
          WHERE task_id = ? AND seq > ? ORDER BY seq ASC`,
    args: [id, Math.max(0, Math.floor(afterSeq))],
  })
  return (res.rows as unknown as Row[]).map((row) => ({
    seq: num(row.seq),
    type: str(row.event_type),
    payload: parseJson<Record<string, unknown> | null>(row.payload_json, null),
    createdAt: str(row.created_at),
  }))
}

/** 两融是 T-1 附加数据：抓取失败只记 warning，不能让行情或收盘任务整体失败。 */
async function ingestMarginSafe(): Promise<{
  margin: { tradeDate: string; rows: number } | null
  warnings: string[]
}> {
  try {
    const result = await ingestMargin()
    return { margin: { tradeDate: result.tradeDate, rows: result.rows }, warnings: result.warnings }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { margin: null, warnings: [`两融数据未更新：${message.slice(0, 200)}`] }
  }
}

/**
 * 同 type + 参数 + 交易日只允许一个任务。显式 key 可用于“今天只生成一次日报”。
 * 排队/运行/成功任务原样返回；失败或取消的任务重置为排队，让同参数可以重试。
 * force 时已成功任务改用唯一 key 新建，真正触发重建而不是被幂等键吞掉。
 */
export async function enqueueTask(input: {
  type: TaskType
  params?: Record<string, unknown>
  idempotencyKey?: string
}): Promise<TaskRecord> {
  if (!TASK_TYPES.includes(input.type)) throw new Error(`未知任务类型: ${input.type}`)
  const params = input.params && typeof input.params === 'object' ? input.params : {}
  // lane 只由任务类型决定；即使调用方透传 params.lane 也不能改变调度通道。
  const lane: TaskLane = INTERACTIVE_TYPES.has(input.type)
    ? 'interactive'
    : BACKGROUND_TYPES.has(input.type) ? 'background' : 'core'
  const force = params.force === true
  const explicitDate = typeof params.tradeDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(params.tradeDate)
    ? params.tradeDate
    : null
  let idempotencyKey = input.idempotencyKey
  if (!idempotencyKey) {
    const today = todayShanghai()
    let keyScope: string = input.type
    let keyDates: string[] = [explicitDate ?? today]
    if (input.type === 'daily_brief') {
      // 旧键按运行日算且无版本段，历史成功任务会继续占位；v2 与它们隔离。
      keyScope = 'daily_brief:v2'
      if (!explicitDate) {
        // 数据日决定简报目标；保留运行日，盘前失败与收盘后生成才不会被互相吞并。
        const latest = await getLatestMarketDate().catch(() => null)
        keyDates = [today, latest ?? 'no-market']
      }
    }
    idempotencyKey = defaultIdempotencyKey(keyScope, params, keyDates)
  }
  const db = await getDb()
  const tx = await db.transaction('write')
  try {
    const existingRes = await tx.execute({
      sql: 'SELECT * FROM tasks WHERE idempotency_key = ?',
      args: [idempotencyKey],
    })
    let existing = existingRes.rows[0] as unknown as Row | undefined
    if (existing && force && existing.status === 'succeeded') {
      idempotencyKey = `${idempotencyKey}:force:${crypto.randomUUID()}`
      existing = undefined
    }
    if (existing) {
      const id = str(existing.id)
      if (existing.status === 'failed' || existing.status === 'canceled') {
        const now = new Date().toISOString()
        await tx.execute({
          sql: `UPDATE tasks SET status = 'queued', progress = 0, step = '已重新入队', lane = ?,
                result_json = NULL, error_code = NULL, error_message = NULL,
                attempts = 0, started_at = NULL, finished_at = NULL, heartbeat_at = NULL,
                created_at = ?
                WHERE id = ? AND status IN ('failed', 'canceled')`,
          args: [lane, now, id],
        })
        await appendTaskEvent(id, 'queued', { type: input.type, retry: true }, tx)
        const reset = await tx.execute({ sql: 'SELECT * FROM tasks WHERE id = ?', args: [id] })
        await tx.commit()
        if (!reset.rows[0]) throw new Error('任务重新入队失败')
        return mapTask(reset.rows[0] as unknown as Row)
      }
      await tx.commit()
      return mapTask(existing)
    }

    const id = crypto.randomUUID()
    await tx.execute({
      sql: `INSERT INTO tasks
        (id, type, params_json, status, progress, step, idempotency_key, attempts, model, cost_micros, created_at, lane)
        VALUES (?, ?, ?, 'queued', 0, '已入队', ?, 0, ?, 0, ?, ?)`,
      args: [id, input.type, JSON.stringify(params), idempotencyKey, MODEL, new Date().toISOString(), lane],
    })
    await appendTaskEvent(id, 'queued', { type: input.type }, tx)
    const inserted = await tx.execute({ sql: 'SELECT * FROM tasks WHERE id = ?', args: [id] })
    await tx.commit()
    if (!inserted.rows[0]) throw new Error('任务入队失败')
    return mapTask(inserted.rows[0] as unknown as Row)
  } catch (err) {
    try { await tx.rollback() } catch { /* tx already closed */ }
    throw err
  }
}

/**
 * 单只标的补行情：已有原始日线就跳过。
 * 失败不额外建表，等下一次行情入库的漏项扫描重新入队。
 */
export async function enqueueMarketBackfill(code: string): Promise<TaskRecord | null> {
  if (process.env.COCKPIT_DEMO === '1') return null
  const normalized = normalizeCode(code)
  if (!normalized) return null
  const db = await getDb()
  const existing = await db.execute({
    sql: "SELECT 1 FROM market_bars WHERE code = ? AND adjust_type = 'raw' LIMIT 1",
    args: [normalized],
  })
  if (existing.rows[0]) return null
  const task = await enqueueTask({ type: 'market_backfill', params: { code: normalized } })
  if (task.status === 'queued') scheduleTaskDrain()
  return task
}

/**
 * 行情入库后扫一遍自选持仓，仍无日线的标的排队补齐。
 * 免费源整批入库只取前 60 只，靠这里把漏下的标的逐只补上。
 */
export async function queueWatchlistBackfills(limit = MAX_BACKFILLS_PER_SWEEP): Promise<string[]> {
  if (process.env.COCKPIT_DEMO === '1') return []
  const safeLimit = Math.max(0, Math.min(MAX_BACKFILLS_PER_SWEEP, Math.floor(limit)))
  if (safeLimit === 0) return []
  try {
    const db = await getDb()
    const res = await db.execute({
      sql: `SELECT DISTINCT code FROM (
              SELECT code FROM watchlist_items
              UNION
              SELECT code FROM positions WHERE account_id <> 'demo-account' AND shares > 0
            ) codes
            WHERE NOT EXISTS (
              SELECT 1 FROM market_bars b WHERE b.code = codes.code AND b.adjust_type = 'raw'
            )
            ORDER BY code LIMIT ?`,
      args: [safeLimit],
    })
    const codes = res.rows.map((row) => str(row.code)).filter(Boolean)
    for (const code of codes) {
      await enqueueTask({ type: 'market_backfill', params: { code } })
    }
    // 只在行情入库任务内调用；当前任务结束后 drain 循环会接着认领这些补库任务。
    return codes
  } catch (err) {
    // 补漏是附属步骤；失败不能把已经写入数据的行情入库任务改判为失败。
    console.error('[cockpit/tasks] backfill sweep', err instanceof Error ? err.message : err)
    return []
  }
}

/**
 * 新闻管线跑完后顺带扫值守；按小时幂等，重复扫描由 trigger_key 去重兜底。
 * 附属步骤失败不能把已经完成的新闻管线任务判成失败。
 */
export async function queueResearchWatchScan(notify = true): Promise<string | null> {
  if (process.env.COCKPIT_DEMO === '1') return null
  try {
    const bucket = new Date().toISOString().slice(0, 13)
    const task = await enqueueTask({
      type: 'research_watch_scan',
      params: { notify },
      idempotencyKey: `watch-scan:${bucket}`,
    })
    if (task.status === 'queued') scheduleTaskDrain()
    return task.id
  } catch (err) {
    console.error('[cockpit/tasks] watch scan', err instanceof Error ? err.message : err)
    return null
  }
}

/** 每个交易日最多自动巡检一次，模型调用次数另受每日上限约束。 */
export async function queueAutoThesisAudit(tradeDate: string, notify = true): Promise<string | null> {
  if (process.env.COCKPIT_DEMO === '1') return null
  try {
    const task = await enqueueTask({
      type: 'thesis_audit',
      params: { limit: 2, notify },
      idempotencyKey: `thesis-audit:${tradeDate}`,
    })
    if (task.status === 'queued') scheduleTaskDrain()
    return task.id
  } catch (err) {
    console.error('[cockpit/tasks] thesis audit', err instanceof Error ? err.message : err)
    return null
  }
}

async function setProgress(id: string, progress: number, step: string): Promise<void> {
  const db = await getDb()
  await db.execute({
    sql: 'UPDATE tasks SET progress = ?, step = ?, heartbeat_at = ? WHERE id = ? AND status = ?',
    args: [Math.max(0, Math.min(100, Math.floor(progress))), step, new Date().toISOString(), id, 'running'],
  })
}

/**
 * 长任务可能很久才走到下一个进度点；独立心跳避免 5 分钟租约把仍在执行的
 * 任务重新放回队列。任务结束时调用返回的 stop，定时器不阻止进程退出。
 */
export function startTaskHeartbeat(taskId: string, intervalMs = 10_000): () => void {
  const tick = async () => {
    try {
      const db = await getDb()
      await db.execute({
        sql: "UPDATE tasks SET heartbeat_at = ? WHERE id = ? AND status = 'running'",
        args: [new Date().toISOString(), taskId],
      })
    } catch (err) {
      console.error('[cockpit/tasks] heartbeat', err instanceof Error ? err.message : err)
    }
  }
  const timer = setInterval(() => { void tick() }, Math.max(10, intervalMs))
  timer.unref?.()
  return () => clearInterval(timer)
}

/**
 * 写事务内先选再标记，避免两个进程拿到同一行。指定 lane 时只和同 lane 互斥；
 * 不指定时保持旧的全局串行语义，供单步调用与测试使用。
 */
export async function claimNextTask(lane?: TaskLane): Promise<TaskRecord | null> {
  const db = await getDb()
  const staleBefore = new Date(Date.now() - LEASE_MS).toISOString()
  const tx = await db.transaction('write')
  try {
    await tx.execute({
      // heartbeat 为空说明进程在首次心跳前就崩了，同样按租约过期回收。
      sql: `UPDATE tasks SET status = 'queued', step = '租约过期，等待重试', heartbeat_at = NULL
            WHERE status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at < ?)
              ${lane ? 'AND lane = ?' : ''}`,
      args: lane ? [staleBefore, lane] : [staleBefore],
    })
    // 同 lane 串行：核心链路和交互研究可以各跑一个，互不阻塞。
    const running = await tx.execute({
      sql: `SELECT id FROM tasks WHERE status = 'running' ${lane ? 'AND lane = ?' : ''} LIMIT 1`,
      args: lane ? [lane] : [],
    })
    if (running.rows[0]) {
      await tx.rollback()
      return null
    }
    const candidate = await tx.execute({
      sql: `SELECT id FROM tasks WHERE status = 'queued' ${lane ? 'AND lane = ?' : ''}
            ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      args: lane ? [lane] : [],
    })
    if (!candidate.rows[0]) {
      await tx.rollback()
      return null
    }
    const id = str(candidate.rows[0].id)
    const now = new Date().toISOString()
    await tx.execute({
      sql: `UPDATE tasks SET status = 'running', progress = 5, step = '开始执行',
            started_at = ?, heartbeat_at = ?, attempts = attempts + 1, error_code = NULL, error_message = NULL
            WHERE id = ? AND status = 'queued'`,
      args: [now, now, id],
    })
    const row = await tx.execute({ sql: 'SELECT * FROM tasks WHERE id = ?', args: [id] })
    await tx.commit()
    if (!row.rows[0]) return null
    const task = mapTask(row.rows[0] as unknown as Row)
    await appendTaskEvent(task.id, 'started', { attempt: task.attempts }, db)
    return task
  } catch (err) {
    try { await tx.rollback() } catch { /* tx already closed */ }
    throw err
  }
}

function paperParams(params: Record<string, unknown>): { tradeDate?: string; experimentId?: string; slot?: string } {
  return {
    tradeDate: typeof params.tradeDate === 'string' ? params.tradeDate : undefined,
    experimentId: typeof params.experimentId === 'string' ? params.experimentId : undefined,
    slot: typeof params.slot === 'string' ? params.slot : undefined,
  }
}

function paperTaskResult(result: PaperJobResult): Record<string, unknown> {
  // detail 可能带 skipped 等计数字段；先铺 detail，再用任务级字段覆盖。
  return {
    ...result.detail,
    skipped: result.skipped,
    reason: result.reason ?? null,
    tradeDate: result.tradeDate,
  }
}

/** 行情未入库是暂态：留成失败让调度器退避重试，否则当天结算被一次跳过就永远不补。 */
function assertPaperDataReady(result: PaperJobResult): void {
  if (result.skipped && result.reason === 'NO_MARKET_DATA') {
    throw new Error(`${result.tradeDate} 行情尚未入库，等待下一轮重试`)
  }
}

/** 模型/数据暂态失败也要走任务重试，不能静默留空。 */
const AGENT_RETRYABLE = new Set([
  'NO_MARKET_DATA', 'LLM_INVALID_OUTPUT', 'LLM_TIMEOUT', 'LLM_UNAVAILABLE',
  'LLM_NOT_CONFIGURED', 'PLAN_PERSIST_FAILED', 'STALE_QUOTE', 'ALREADY_PLANNING',
])

function assertAgentResult(
  result: { skipped: boolean; reason?: string; barsDate?: string; tradeDate?: string },
  failureText: string,
): void {
  if (result.skipped && result.reason && AGENT_RETRYABLE.has(result.reason)) {
    // 任务中心与通知直接展示这句，不能把内部错误码（LLM_INVALID_OUTPUT 等）原样写出去。
    const reason = AGENT_FAILURE_REASON[result.reason] ?? '未知原因'
    throw new Error(`${result.barsDate || result.tradeDate || ''} ${failureText}（${reason}），等待重试`)
  }
}

function assertAgentPlanGenerated(result: { skipped: boolean; reason?: string; barsDate: string }): void {
  assertAgentResult(result, '投资顾问计划未生成')
}

async function runTask(task: TaskRecord): Promise<Record<string, unknown>> {
  const params = task.params || {}
  switch (task.type) {
    case 'news_pipeline': {
      const batchId = defaultBatchId()
      await setProgress(task.id, 10, '抓取新闻源')
      const counts = await withPipelineRun(
        'fetch',
        batchId,
        () => archiveNews(),
        (r: Record<string, number>) => Object.entries(r)
          .filter(([key]) => key !== 'duplicates')
          .reduce((sum, [, value]) => sum + (value || 0), 0),
      )
      const fetched = Object.entries(counts)
        .filter(([key]) => key !== 'duplicates')
        .reduce((sum, [, value]) => sum + (value || 0), 0)

      if (!await llmConfigured()) {
        // 值守扫描是确定性的，不依赖 LLM，新闻抓到就该扫。
        await queueResearchWatchScan()
        return { fetched, duplicates: counts.duplicates || 0, analyzed: 0, deepAnalyzed: 0, threads: 0, skipped: 'no_llm' }
      }

      await setProgress(task.id, 35, 'LLM 信号打分与实体映射')
      const analysis = await withPipelineRun(
        'analyze',
        batchId,
        () => analyzeUnanalyzedNews(),
        (r) => r.analyzed,
      )

      await setProgress(task.id, 60, '深挖高分信号')
      const deep = await withPipelineRun(
        'deep-analyze',
        batchId,
        () => deepAnalyzeSignals(),
        (r) => r.analyzed,
      )

      await setProgress(task.id, 80, '串联事件线索')
      let threads = 0
      let threadsSkipped = false
      let threadsError: string | null = null
      // 与 cron 端点共用同一个 6h 节流 + 失败退避闸门；否则 30 分钟一轮会把 LLM 用量推高 12 倍。
      if (await pipelineSkipReason('event-threads', EVENT_THREADS_FRESH_MS)) {
        threadsSkipped = true
      } else {
        try {
          const events = await withPipelineRun(
            'event-threads',
            batchId,
            () => detectEventThreads(24),
            (r) => r.threads?.length || 0,
          )
          threads = events.threads?.length || 0
        } catch (err) {
          // 只有已成功记入 pipeline_run 的业务失败才吞掉（按退避重试，不拖垮抓取与打分）；
          // start/finish 落库失败等基础设施异常必须上抛，让任务中心重试整条任务。
          if (!isRecordedPipelineFailure(err)) throw err
          threadsError = sanitizeErrorMessage(err instanceof Error ? err.message : String(err))
        }
      }

      await queueResearchWatchScan()
      return {
        fetched,
        duplicates: counts.duplicates || 0,
        analyzed: analysis.analyzed,
        analysisErrors: analysis.errors,
        deepAnalyzed: deep.analyzed,
        deepErrors: deep.errors,
        threads,
        threadsSkipped,
        ...(threadsError ? { threadsError } : {}),
      }
    }
    case 'market_snapshot': {
      const tradeDate = todayShanghai()
      if (!await isChinaMarketOpen(tradeDate)) {
        return { tradeDate, skipped: 'not_trading_day' }
      }
      // saveMarketData 按“今天”写日线：盘中手动触发会把盘中价当成收盘价，必须等收盘后。
      if (shanghaiClock().minutes < 15 * 60 + 5) {
        return { tradeDate, skipped: 'before_close' }
      }
      // 只认收盘后的成功：盘中手动/历史抓取不能算作今天的收盘快照，
      // 否则 15:35 之后会被 6h 窗口挡住，盘中价就被当成收盘价留下来了。
      if (await isJobFreshSince('fetch-market', marketCloseAt(tradeDate))) {
        return { tradeDate, skipped: 'fresh' }
      }
      await setProgress(task.id, 20, '抓取行业板块日行情')
      const result = await withPipelineRun(
        'fetch-market',
        defaultBatchId(),
        async () => {
          const rows = await fetchMarketData()
          const saved = await saveMarketData(rows)
          if (saved === 0) throw new Error('no market rows fetched (upstream unavailable)')
          await setProgress(task.id, 80, '重建信号有效性回测')
          const backtest = await runBacktest()
          return { marketRows: saved, backtestPairs: backtest.pairs }
        },
        (r) => r.marketRows + r.backtestPairs,
      )
      return { tradeDate, ...result }
    }
    case 'daily_brief': {
      const requested = typeof params.tradeDate === 'string' ? params.tradeDate : null
      const today = todayShanghai()
      const latest = await getLatestMarketDate()
      const needsGuard = !requested && !params.force && latest != null && latest < today
      const decision = resolveDailyBriefDate({
        requested,
        force: Boolean(params.force),
        today,
        latestMarketDate: latest,
        todayOpen: needsGuard
          ? await isChinaMarketOpen(today, { allowNetwork: false }).catch(() => false)
          : false,
      })
      if (decision.ok === false) throw new Error(decision.message)
      const tradeDate = decision.tradeDate
      // 简报会被单独重跑，不能只依赖 daily_close 抓公告，否则「政策与公告」永远为空。
      await setProgress(task.id, 15, '抓取官方公告与政策')
      let documents = 0
      const warnings: string[] = []
      try {
        const official = await ingestOfficialDocuments({ tradeDate })
        documents = official.documents
        warnings.push(...official.warnings)
      } catch (err) {
        // 公告失败不阻断简报；来源健康度会同时标红。
        warnings.push(`官方公告未完成：${err instanceof Error ? err.message : String(err)}`)
      }
      await setProgress(task.id, 25, '构建事实包')
      const report = await buildAndStoreDailyReport(tradeDate, {
        force: Boolean(params.force),
        taskId: task.id,
      })
      await setProgress(task.id, 85, '校验并发布')
      return {
        reportId: report.reportId,
        tradeDate,
        version: report.version,
        claim: report.payload.hero.claim,
        confidence: report.payload.hero.confidence.label,
        narrative: Boolean(report.payload.narrative),
        narrativeModel: report.payload.narrative?.model || null,
        documents,
        warnings,
      }
    }
    case 'market_ingest': {
      const tradeDate = typeof params.tradeDate === 'string' ? params.tradeDate : undefined
      const prefer = params.prefer === 'free' ? 'free' : 'auto'
      await setProgress(task.id, 15, prefer === 'free'
        ? '拉取免费行情（东财 → 新浪 → 腾讯）'
        : '检查数据源与交易日历')
      const ingest = await ingestMarket({ tradeDate, prefer })
      await setProgress(task.id, 85, '写入日线、广度与成交额')
      await setProgress(task.id, 88, '同步两融余额（东财，T-1）')
      const margin = await ingestMarginSafe()
      await setProgress(task.id, 92, '排队补齐缺失的自选/持仓行情')
      const backfillQueued = await queueWatchlistBackfills()
      return {
        tradeDate: ingest.tradeDate,
        source: ingest.source,
        fallbackFromTushare: ingest.fallbackFromTushare,
        bars: ingest.bars,
        indices: ingest.indices,
        universe: ingest.universe,
        breadth: ingest.breadth,
        turnover: ingest.turnover,
        limitUpDownAvailable: ingest.limitUpDownAvailable,
        limitPoolWritten: ingest.limitPoolWritten,
        margin: margin.margin,
        backfillQueued: backfillQueued.length,
        warnings: [...ingest.warnings, ...margin.warnings],
      }
    }
    case 'market_backfill': {
      const code = normalizeCode(params.code)
      if (!code) throw new Error('股票代码无效')
      const tradeDate = typeof params.tradeDate === 'string' ? params.tradeDate : undefined
      await setProgress(task.id, 30, '拉取个股日线（东财 → 新浪 → 腾讯）')
      const ingest = await ingestFreeSymbol({ code, tradeDate })
      await setProgress(task.id, 90, '写入日线')
      return {
        code,
        tradeDate: ingest.tradeDate,
        bars: ingest.bars,
        source: ingest.source,
      }
    }
    case 'akshare_ingest': {
      const tradeDate = typeof params.tradeDate === 'string' ? params.tradeDate : undefined
      await setProgress(task.id, 15, '检查 AKShare 侧车配置')
      const ingest = await ingestAkshare({ tradeDate })
      await setProgress(task.id, 85, '写入 T2 日线与涨停池')
      return {
        configured: ingest.configured,
        tradeDate: ingest.tradeDate,
        codes: ingest.codes,
        bars: ingest.bars,
        insertedBars: ingest.insertedBars,
        limitPool: ingest.limitPool,
        limitPoolWritten: ingest.limitPoolWritten,
        warnings: ingest.warnings,
      }
    }
    case 'daily_close': {
      const requested = typeof params.tradeDate === 'string' ? params.tradeDate : undefined
      await setProgress(task.id, 15, '拉取收盘行情（Tushare 优先，免费源兜底）')
      const ingest = await ingestMarket({ tradeDate: requested })
      // 指定日期时数据源可能尚未更新并回落到上一日；宁可失败重试，也不能把旧行情写成今日简报。
      if (requested && ingest.tradeDate !== requested) {
        throw new Error(`${requested} 收盘行情尚未入库（数据源最新 ${ingest.tradeDate}），稍后重试`)
      }
      await setProgress(task.id, 30, '同步两融余额（东财，T-1）')
      const margin = await ingestMarginSafe()
      const warnings = [...ingest.warnings, ...margin.warnings]
      const backfillQueued = await queueWatchlistBackfills()

      await setProgress(task.id, 45, '抓取官方公告与政策')
      let documents = 0
      try {
        const official = await ingestOfficialDocuments({ tradeDate: ingest.tradeDate })
        documents = official.documents
        warnings.push(...official.warnings)
      } catch (err) {
        // 官方公告失败不能阻断已入库行情与简报；来源健康度会同时标红。
        warnings.push(`官方公告未完成：${err instanceof Error ? err.message : String(err)}`)
      }

      await setProgress(task.id, 65, '生成并校验收盘简报')
      const report = await buildAndStoreDailyReport(ingest.tradeDate, {
        force: Boolean(params.force),
        taskId: task.id,
      })
      await setProgress(task.id, 92, '发布简报并写入通知')
      const auditQueued = await queueAutoThesisAudit(ingest.tradeDate)
      return {
        tradeDate: ingest.tradeDate,
        auditQueued: Boolean(auditQueued),
        ingest: {
          source: ingest.source,
          fallbackFromTushare: ingest.fallbackFromTushare,
          bars: ingest.bars,
          indices: ingest.indices,
          breadth: ingest.breadth,
          turnover: ingest.turnover,
        },
        margin: margin.margin,
        backfillQueued: backfillQueued.length,
        documents,
        reportId: report.reportId,
        version: report.version,
        claim: report.payload.hero.claim,
        confidence: report.payload.hero.confidence.label,
        narrative: Boolean(report.payload.narrative),
        narrativeModel: report.payload.narrative?.model || null,
        warnings,
      }
    }
    case 'paper_cards_next_day': {
      await setProgress(task.id, 30, '同步标的元数据与宇宙')
      // 任务参数叫 tradeDate，卡片生成按“用哪天的行情”取值，必须显式映射。
      const { tradeDate, experimentId } = paperParams(params)
      const result = await runPaperCards({ barsDate: tradeDate, experimentId, mode: 'next_day' })
      assertPaperDataReady(result)
      await setProgress(task.id, 90, '写入决策卡与快照')
      return {
        ...paperTaskResult(result),
        cardTradeDate: result.cardTradeDate,
        cards: result.cards,
        observe: result.observe,
        warnings: result.warnings,
      }
    }
    case 'paper_position_scan': {
      await setProgress(task.id, 30, '读取持仓与止损')
      const result = await runPaperPositionScan(paperParams(params))
      assertPaperDataReady(result)
      await setProgress(task.id, 90, '写入持仓卡')
      return {
        ...paperTaskResult(result),
        cardTradeDate: result.cardTradeDate,
        cards: result.cards,
        observe: result.observe,
        warnings: result.warnings,
      }
    }
    case 'paper_preopen_check': {
      await setProgress(task.id, 30, '复核停牌/ST/风险状态')
      const result = await runPaperPreopen(paperParams(params))
      await setProgress(task.id, 90, '影子账户执行')
      return paperTaskResult(result)
    }
    case 'paper_cutoff': {
      await setProgress(task.id, 40, '冻结已确认委托')
      const result = await runPaperCutoff(paperParams(params))
      await setProgress(task.id, 90, '作废未确认决策卡')
      return paperTaskResult(result)
    }
    case 'paper_settle': {
      await setProgress(task.id, 30, '读取官方开盘价')
      const result = await runPaperSettle(paperParams(params))
      assertPaperDataReady(result)
      await setProgress(task.id, 90, '结算委托')
      return paperTaskResult(result)
    }
    case 'paper_reconcile': {
      await setProgress(task.id, 30, '估值与账本核对')
      const result = await runPaperNavAndReconcile(paperParams(params))
      assertPaperDataReady(result)
      await setProgress(task.id, 90, '写入净值与对账')
      return paperTaskResult(result)
    }
    case 'paper_review_daily': {
      await setProgress(task.id, 40, '汇总当日事实')
      const result = await runPaperDailyReview(paperParams(params))
      await setProgress(task.id, 90, '生成复盘叙述')
      return paperTaskResult(result)
    }
    case 'paper_review_weekly': {
      await setProgress(task.id, 40, '汇总本周净值与成交')
      const result = await runPaperWeeklyReview(paperParams(params))
      await setProgress(task.id, 90, '生成周复盘')
      return paperTaskResult(result)
    }
    case 'paper_evaluate_outcomes': {
      await setProgress(task.id, 40, '评估到期决策卡')
      const result = await runPaperEvaluateOutcomes(paperParams(params))
      await setProgress(task.id, 90, '写入 5/20/60 日结果')
      return paperTaskResult(result)
    }
    case 'paper_agent_plan': {
      await setProgress(task.id, 20, '汇总行情、新闻与账户')
      const { tradeDate, experimentId } = paperParams(params)
      await setProgress(task.id, 45, '投资顾问生成次日计划')
      const result = await runPaperAgentPlan({
        barsDate: tradeDate,
        experimentId,
        triggerSource: params.manual === true ? 'manual' : 'scheduled',
      })
      assertAgentPlanGenerated(result)
      await setProgress(task.id, 90, '写入决策与审计记录')
      return {
        ...result.detail,
        skipped: result.skipped,
        reason: result.reason ?? null,
        barsDate: result.barsDate,
        planTradeDate: result.planTradeDate ?? null,
        runId: result.runId ?? null,
        decisions: result.decisions ?? 0,
        warnings: result.warnings ?? [],
      }
    }
    case 'paper_agent_outcomes': {
      await setProgress(task.id, 40, '评估 agent 决策的 1/5/20 日结果')
      const result = await runPaperAgentOutcomes(paperParams(params))
      await setProgress(task.id, 90, '写入正确率与校准样本')
      return {
        ...result.detail,
        skipped: result.skipped,
        reason: result.reason ?? null,
        tradeDate: result.tradeDate,
      }
    }
    case 'paper_intraday': {
      await setProgress(task.id, 20, '汇总盘中快照与账户')
      const { tradeDate, slot, experimentId } = paperParams(params)
      await setProgress(task.id, 45, '投资顾问盘中决策并成交')
      const result = await runPaperIntraday({
        tradeDate,
        slot,
        experimentId,
        triggerSource: params.manual === true ? 'manual' : 'scheduled',
      })
      assertAgentResult(result, '投资顾问盘中交易未完成')
      await setProgress(task.id, 90, '写入委托与审计记录')
      return {
        ...result.detail,
        skipped: result.skipped,
        reason: result.reason ?? null,
        tradeDate: result.tradeDate,
        slot: result.slot,
        runId: result.runId ?? null,
        decisions: result.decisions ?? 0,
        orders: result.orders ?? 0,
        warnings: result.warnings ?? [],
      }
    }
    case 'thesis_review': {
      await setProgress(task.id, 30, '读取论点与证据')
      const theses = await getTheses()
      const code = typeof params.code === 'string' ? params.code : null
      const target = code ? theses.filter((thesis) => thesis.code === code) : theses
      if (target.length === 0) throw new Error('没有可复核的论点')
      const db = await getDb()
      const now = new Date().toISOString()
      for (const thesis of target) {
        await db.execute({
          sql: 'UPDATE theses SET last_reviewed_at = ?, updated_at = ? WHERE id = ?',
          args: [now, now, thesis.id],
        })
      }
      await setProgress(task.id, 85, '写入复核时间')
      return {
        reviewed: target.length,
        weakened: target.filter((thesis) => thesis.status === 'weakened').length,
        codes: target.map((thesis) => thesis.code),
      }
    }
    case 'thesis_audit': {
      await setProgress(task.id, 20, '选择待巡检论点')
      let thesisIds: string[] | undefined
      const code = typeof params.code === 'string' ? params.code.trim() : ''
      if (code) {
        const normalized = normalizeCode(code) || code
        const targets = (await getTheses()).filter((thesis) => thesis.code === normalized || thesis.code === code)
        if (targets.length === 0) throw new Error('没有匹配的论点')
        thesisIds = targets.map((thesis) => thesis.id)
      } else if (Array.isArray(params.thesisIds)) {
        thesisIds = params.thesisIds
          .filter((item): item is string => typeof item === 'string')
          .slice(0, 3)
      }
      await setProgress(task.id, 45, '收集新闻、行情与预警证据')
      const result = await runThesisAudits({
        thesisIds,
        limit: Math.max(1, Math.min(3, num(params.limit, 2))),
        force: params.force === true,
        notify: params.notify !== false,
        taskId: task.id,
      })
      const verdicts = result.audits.reduce<Record<string, number>>((acc, audit) => {
        acc[audit.verdict] = (acc[audit.verdict] || 0) + 1
        return acc
      }, {})
      await setProgress(task.id, 90, '写入巡检结果')
      return {
        noLlm: Boolean(result.noLlm),
        reviewed: result.audits.length + result.reused.length,
        audits: result.audits.length,
        reused: result.reused.length,
        suggested: result.audits.filter((audit) => audit.suggestedPatch).length,
        verdicts,
        failures: result.failures,
        skipped: result.skipped,
      }
    }
    case 'research_watch_scan': {
      await setProgress(task.id, 25, '扫描新闻、行情与预警')
      const watchId = typeof params.watchId === 'string' ? params.watchId.trim() : ''
      // 定时任务跨账号扫描；命中后的通知靠冷却与每日上限节流。
      const result = await scanResearchWatches({
        id: watchId || undefined,
        allUsers: true,
        notify: params.notify !== false,
      })
      await setProgress(task.id, 90, '写入命中与提醒')
      return {
        scanned: result.scanned,
        hits: result.hits.length,
        notified: result.notified,
        skipped: result.skipped,
        recent: result.hits.slice(0, 5).map((hit) => ({
          watchId: hit.watchId,
          kind: hit.triggerKind,
          title: hit.title,
        })),
      }
    }
    case 'ask': {
      const question = typeof params.question === 'string' ? params.question.trim() : ''
      if (!question) throw new Error('问题不能为空')
      await setProgress(task.id, 35, '检索最新简报')
      const payload = await getTodayPayload()
      if (!payload) throw new Error('没有可引用的简报，先生成日报')
      await setProgress(task.id, 65, '引用事实包作答')
      const result = await answerBriefQuestion(question, payload, task.id)
      return {
        question,
        answer: result.answer,
        citations: result.citations,
        tradeDate: payload.tradeDate,
        model: result.model,
        fallbackReason: result.fallbackReason || null,
      }
    }
    case 'weekly_review': {
      await setProgress(task.id, 30, '汇总持仓与论点')
      const live = await liveQuotesAvailable()
      const [portfolio, theses, journal] = await Promise.all([
        getPortfolio({ live }),
        getTheses(),
        getJournal(20),
      ])
      return {
        totalValue: portfolio.totalValue,
        totalPnl: portfolio.totalPnl,
        positions: portfolio.positions.length,
        theses: theses.length,
        weakened: theses.filter((thesis) => thesis.status === 'weakened').length,
        journalEntries: journal.length,
        note: '周报为结构汇总；结论需逐条核对证据后再写入研究页。',
      }
    }
    case 'symbol_deep_dive': {
      const code = typeof params.code === 'string' ? params.code : ''
      if (!code) throw new Error('缺少股票代码')
      await setProgress(task.id, 35, '读取个股事实')
      const detail = await getStockDetail(code, { live: await liveQuotesAvailable() })
      if (!detail) throw new Error(`未找到标的 ${code}`)
      return {
        code: detail.code,
        name: detail.name,
        price: detail.price,
        thesisStatus: detail.thesis?.status || null,
        evidence: detail.evidence.slice(0, 5),
        documents: detail.documents.slice(0, 3).map((doc) => ({ id: doc.id, title: doc.title, source: doc.source.id })),
      }
    }
    case 'desk_tick': {
      const tradeDate = typeof params.tradeDate === 'string' ? params.tradeDate : undefined
      const result = await refreshDesk({
        tradeDate,
        onProgress: (progress, step) => setProgress(task.id, progress, step),
      })
      // 收盘刷新后按触发评分把高优先级预警送进 interactive lane，不阻塞核心链路
      const autoIds = await queueAutoInvestigations(result.tradeDate)
      for (const investigationId of autoIds) {
        await enqueueTask({ type: 'desk_investigation', params: { investigationId } })
      }
      // 入队失败或进程中断会让调查停在 queued，刷新时补建任务（幂等键保证不重复）。
      const pending = await listInvestigations({ status: 'queued', limit: 50 })
      for (const item of pending) {
        if (autoIds.includes(item.id)) continue
        await enqueueTask({ type: 'desk_investigation', params: { investigationId: item.id } })
      }
      if (autoIds.length || pending.length) scheduleTaskDrain()
      return { ...result, autoInvestigations: autoIds.length }
    }
    case 'desk_investigation': {
      let investigationId = typeof params.investigationId === 'string' ? params.investigationId : ''
      if (!investigationId) {
        const alertId = typeof params.alertId === 'string' ? params.alertId : undefined
        const judgmentId = typeof params.judgmentId === 'string' ? params.judgmentId : undefined
        if (!alertId && !judgmentId) throw new Error('缺少调查 ID')
        // 研究助手只能看到预警/判断，拿不到内部调查 id：入队时按引用创建或复用当天调查。
        const { investigation } = await createInvestigation({
          alertId,
          judgmentId,
          triggerReason: '研究助手发起深挖',
          question: typeof params.question === 'string' ? params.question : undefined,
        })
        investigationId = investigation.id
      }
      const result = await runInvestigation(investigationId, {
        onProgress: (progress, step) => setProgress(task.id, progress, step),
      })
      return {
        investigationId: result.id,
        alertId: result.alertId,
        conclusion: result.conclusion,
        confidence: result.confidence,
        evidenceStrength: result.evidenceStrength,
        stepsUsed: result.stepsUsed,
        tokensUsed: result.tokensUsed,
      }
    }
    case 'db_backup': {
      await setProgress(task.id, 20, 'VACUUM INTO 备份')
      const reason = typeof params.reason === 'string' && params.reason.trim()
        ? params.reason.trim().slice(0, 40)
        : 'scheduled'
      const result = await createDbBackup({ reason })
      await setProgress(task.id, 90, result.skipped ? '跳过备份' : '写入校验清单')
      if (isOpsSkipped(result)) return { skipped: true, reason: result.reason }
      return {
        skipped: false,
        file: result.file,
        bytes: result.manifest.bytes,
        sha256: result.manifest.sha256,
        schemaVersion: result.manifest.schemaVersion,
        redactedSettings: result.manifest.redactedSettings,
        removed: result.removed,
      }
    }
    case 'db_restore_drill': {
      await setProgress(task.id, 20, '复制最新备份到临时目录')
      const result = await runRestoreDrill()
      await setProgress(task.id, 90, '汇总演练结果')
      if (isOpsSkipped(result)) return { skipped: true, reason: result.reason }
      if (!result.ok) {
        const failed = result.checks
          .filter((check) => !check.pass)
          .map((check) => `${check.label}${check.detail ? `（${check.detail}）` : ''}`)
        throw new Error(`恢复演练未通过：${failed.join('；')}`)
      }
      return {
        skipped: false,
        ok: true,
        backup: result.backup,
        accounts: result.rebuild.accounts,
        checks: result.checks.map((check) => check.name),
        durationMs: result.durationMs,
      }
    }
    default:
      throw new Error(`未知任务类型: ${task.type}`)
  }
}

function taskNotification(
  task: TaskRecord,
  status: 'succeeded' | 'failed',
  result: Record<string, unknown> | undefined,
  errorMessage?: string,
): { title: string; body?: string; deepLink?: string; severity: 'info' | 'warn' } {
  const label = TASK_LABEL[task.type] || task.type
  if (status === 'failed') {
    return {
      title: `${label}失败`,
      body: errorMessage || '任务未完成，请到任务中心查看重试记录。',
      deepLink: '/tasks',
      severity: 'warn',
    }
  }
  const data = result || {}
  switch (task.type) {
    case 'daily_brief':
    case 'daily_close':
      return {
        title: '收盘简报已生成',
        body: [
          data.tradeDate ? String(data.tradeDate) : '',
          data.version ? `v${String(data.version)}` : '',
          data.claim ? String(data.claim) : '',
        ].filter(Boolean).join(' · ').slice(0, 500),
        deepLink: '/today',
        severity: 'info',
      }
    case 'thesis_review':
      return {
        title: '论点复核完成',
        body: `已复核 ${String(data.reviewed ?? 0)} 条论点${data.weakened ? `，其中 ${String(data.weakened)} 条出现反证` : ''}。`,
        deepLink: '/agent?tab=research',
        severity: 'info',
      }
    case 'thesis_audit': {
      if (data.noLlm) {
        return {
          title: '论点巡检已跳过',
          body: '未配置模型，本次未执行巡检；证据包仍可通过手动巡检生成。',
          deepLink: '/agent?tab=research',
          severity: 'info',
        }
      }
      const failures = Array.isArray(data.failures) ? data.failures.length : 0
      return {
        title: data.audits ? '论点巡检完成' : '论点巡检未产生新结论',
        body: [
          `复核 ${String(data.reviewed ?? 0)} 条`,
          data.audits ? `新巡检 ${String(data.audits)} 条` : '',
          data.reused ? `复用 ${String(data.reused)} 条` : '',
          data.suggested ? `${String(data.suggested)} 条有建议` : '',
          failures ? `${String(failures)} 条失败` : '',
        ].filter(Boolean).join(' · '),
        deepLink: '/agent?tab=research',
        severity: failures ? 'warn' : 'info',
      }
    }
    case 'research_watch_scan':
      return {
        title: data.hits ? '研究值守有新命中' : '研究值守扫描完成',
        body: [
          `${String(data.scanned ?? 0)} 条规则`,
          `${String(data.hits ?? 0)} 条命中`,
          data.notified ? `已提醒 ${String(data.notified)} 条` : '',
        ].filter(Boolean).join(' · '),
        deepLink: '/agent?tab=research',
        severity: 'info',
      }
    case 'ask':
      return {
        title: '简报问答已完成',
        body: String(data.answer || data.question || '').slice(0, 300),
        deepLink: '/tasks',
        severity: 'info',
      }
    case 'weekly_review':
      return {
        title: '周度复盘已生成',
        body: `持仓 ${String(data.positions ?? 0)} 只 · 论点 ${String(data.theses ?? 0)} 条 · 日志 ${String(data.journalEntries ?? 0)} 条。`,
        deepLink: '/tasks',
        severity: 'info',
      }
    case 'symbol_deep_dive':
      return {
        title: '个股证据已归档',
        body: [data.code, data.name, data.price != null ? `最新价 ${String(data.price)}` : '暂无最新行情']
          .filter(Boolean).join(' · '),
        deepLink: data.code ? `/stock/${encodeURIComponent(String(data.code))}` : '/watchlist',
        severity: 'info',
      }
    case 'market_ingest':
      return {
        title: '行情入库完成',
        body: [
          data.tradeDate,
          data.source ? `来源 ${SOURCE_LABEL[String(data.source)] || String(data.source)}` : '',
          data.bars ? `${String(data.bars)} 根日线` : '',
          data.documents ? `${String(data.documents)} 条公告` : '',
        ].filter(Boolean).join(' · '),
        deepLink: '/today',
        severity: 'info',
      }
    case 'akshare_ingest':
      return {
        title: data.configured === false ? 'T2 补充入库已跳过' : 'T2 补充入库完成',
        body: data.configured === false
          ? '未配置 AKShare 侧车，未写入任何数据。'
          : [data.tradeDate, `${String(data.insertedBars ?? 0)} 根日线新增`, `${String(data.limitPoolWritten ?? 0)} 条涨停池`]
            .filter(Boolean).join(' · '),
        deepLink: '/tasks',
        severity: 'info',
      }
    case 'desk_tick':
      return {
        title: '投研台已刷新',
        body: [data.tradeDate, `${String(data.judgments ?? 0)} 条判断`, `${String(data.alerts ?? 0)} 条预警`]
          .filter(Boolean).join(' · '),
        deepLink: '/desk',
        severity: 'info',
      }
    case 'desk_investigation':
      return {
        title: '预警深挖已完成',
        body: String(data.conclusion || data.question || '').slice(0, 300),
        deepLink: data.alertId ? `/desk?alert=${encodeURIComponent(String(data.alertId))}` : '/desk',
        severity: 'info',
      }
    default:
      return { title: `${label}完成`, deepLink: '/tasks', severity: 'info' }
  }
}

async function finishTask(
  task: TaskRecord,
  status: TaskStatus,
  patch: { progress?: number; step?: string; result?: unknown; errorCode?: string; errorMessage?: string; requeue?: boolean },
): Promise<TaskRecord> {
  const db = await getDb()
  const now = new Date().toISOString()
  if (patch.requeue) {
    await db.execute({
      sql: `UPDATE tasks SET status = 'queued', progress = 0, step = ?, result_json = NULL,
            error_code = ?, error_message = ?, finished_at = NULL, heartbeat_at = NULL
            WHERE id = ?`,
      args: [patch.step || '等待重试', patch.errorCode || null, patch.errorMessage || null, task.id],
    })
    await appendTaskEvent(task.id, 'retry', {
      error: patch.errorMessage || '未知错误',
      attempt: task.attempts,
    }, db)
  } else {
    await db.execute({
      sql: `UPDATE tasks SET status = ?, progress = ?, step = ?, result_json = ?,
            error_code = ?, error_message = ?, finished_at = ?, heartbeat_at = ?
            WHERE id = ?`,
      args: [
        status,
        patch.progress ?? (status === 'succeeded' ? 100 : task.progress),
        patch.step || (status === 'succeeded' ? '完成' : '失败'),
        patch.result === undefined ? null : JSON.stringify(patch.result),
        patch.errorCode || null,
        patch.errorMessage || null,
        now,
        now,
        task.id,
      ],
    })
    await appendTaskEvent(task.id, status, {
      error: patch.errorMessage || null,
      result: patch.result || null,
    }, db)
    // 模型调用成本记在 llm_usage；任务结束后汇总，任务中心才能展示真实花费。
    await db.execute({
      sql: `UPDATE tasks SET cost_micros =
              COALESCE((SELECT SUM(cost_micros) FROM llm_usage WHERE task_id = ?), 0)
            WHERE id = ?`,
      args: [task.id, task.id],
    })
  }
  const row = await getTaskRow(task.id)
  // 自动补库逐只一条、模拟盘每日例行、后台管线每 30 分钟一轮都会刷屏，只报失败。
  const quietSuccess = task.type.startsWith('paper_')
    || task.type === 'news_pipeline'
    || task.type === 'market_snapshot'
  if (!patch.requeue && task.type !== 'market_backfill'
    && (status === 'failed' || (status === 'succeeded' && !quietSuccess))) {
    const result = patch.result && typeof patch.result === 'object'
      ? patch.result as Record<string, unknown>
      : undefined
    const notice = taskNotification(task, status, result, patch.errorMessage)
    await createNotification({
      id: `task:${task.id}:${status}`,
      kind: status === 'succeeded' ? 'task_succeeded' : 'task_failed',
      severity: notice.severity,
      title: notice.title,
      body: notice.body || null,
      deepLink: notice.deepLink || null,
    }).catch((err) => {
      // 通知是附属产物；写失败不能把已完成的任务改判为失败。
      console.error('[cockpit/tasks] notification', err instanceof Error ? err.message : err)
    })
  }
  return row ? mapTask(row) : task
}

export async function processNextTask(lane?: TaskLane): Promise<TaskRecord | null> {
  const task = await claimNextTask(lane)
  if (!task) return null
  const stopHeartbeat = startTaskHeartbeat(task.id)
  try {
    const result = await runTask(task)
    return await finishTask(task, 'succeeded', { progress: 100, step: '完成', result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const safeMessage = sanitizeErrorMessage(message).slice(0, 500)
    if (task.attempts < MAX_ATTEMPTS) {
      return await finishTask(task, 'queued', {
        step: '等待重试',
        errorCode: 'RETRYABLE',
        errorMessage: safeMessage,
        requeue: true,
      })
    }
    return await finishTask(task, 'failed', {
      progress: task.progress,
      step: '失败',
      errorCode: 'TASK_FAILED',
      errorMessage: safeMessage,
    })
  } finally {
    stopHeartbeat()
  }
}

let drainPromise: Promise<void> | null = null
let drainQueued = false

/**
 * 两个 lane 各自串行消化：失败任务 requeue 后立刻再认领一次，重试才真正发生。
 * 运行中又收到 drain 请求时记下标记，本轮结束后再扫一遍，避免吞掉新入队的任务。
 */
export async function drainTasks(): Promise<void> {
  if (drainPromise) {
    drainQueued = true
    return drainPromise
  }
  drainPromise = (async () => {
    do {
      drainQueued = false
      await Promise.all(TASK_LANES.map(async (lane) => {
        while (await processNextTask(lane)) { /* 继续下一条 */ }
      }))
    } while (drainQueued)
  })().finally(() => {
    drainPromise = null
  })
  return drainPromise
}

/** 响应发出后再执行，避免把 worker 时长算进派发请求。 */
export function scheduleTaskDrain(delay = 10): void {
  setTimeout(() => {
    void drainTasks().catch((err) => {
      console.error('[cockpit/tasks] worker', err instanceof Error ? err.message : err)
    })
  }, delay)
}

/** 只取消尚未开始的队列任务；运行中的任务交给租约与超时机制。 */
export async function cancelTask(id: string): Promise<TaskRecord | null> {
  const db = await getDb()
  const now = new Date().toISOString()
  const result = await db.execute({
    sql: `UPDATE tasks SET status = 'canceled', progress = 0, step = '已取消',
          error_code = 'CANCELED', error_message = '用户取消', finished_at = ?, heartbeat_at = ?
          WHERE id = ? AND status = 'queued'`,
    args: [now, now, id],
  })
  if (Number(result.rowsAffected) > 0) {
    await appendTaskEvent(id, 'canceled', { by: 'user' }, db)
  }
  return getTask(id)
}
