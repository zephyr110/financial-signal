import { getDb } from '../db'
import { shanghaiClock } from '../cockpit/market-hours'
import { createNotification } from '../cockpit/notifications'
import { liveSchedulerEnabled } from '../cockpit/live-mode'
import { getPaperOperationalExperiment } from '../paper/repo'
import { getBackupStatus, type BackupStatus } from './backup'

/**
 * 运维健康：调度器心跳、16:40 结算 dead-man 检查、数据健康汇总（备份/演练/快照/任务/对账）。
 * 心跳直接写 app_settings，不走 settings 缓存，避免每次 tick 都让设置缓存失效。
 */

export const SCHEDULER_HEARTBEAT_KEY = 'ops.scheduler.heartbeat'
/** 调度器 30 秒 tick、60 秒写一次心跳；超过 5 分钟没更新视为停摆。 */
export const SCHEDULER_STALE_MS = 5 * 60_000
export const SETTLE_DEADLINE_MINUTES = 16 * 60 + 40
export const SETTLE_DEADLINE_LABEL = '16:40'

export interface SchedulerHeartbeat {
  at: string
  pid: number | null
}

export async function writeSchedulerHeartbeat(at: Date = new Date()): Promise<void> {
  const db = await getDb()
  const payload: SchedulerHeartbeat = { at: at.toISOString(), pid: process.pid }
  await db.execute({
    sql: `INSERT INTO app_settings (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    args: [SCHEDULER_HEARTBEAT_KEY, JSON.stringify(payload)],
  })
}

export async function readSchedulerHeartbeat(): Promise<SchedulerHeartbeat | null> {
  try {
    const db = await getDb()
    const res = await db.execute({ sql: 'SELECT value FROM app_settings WHERE key = ?', args: [SCHEDULER_HEARTBEAT_KEY] })
    if (!res.rows.length) return null
    const parsed = JSON.parse(String(res.rows[0].value)) as Partial<SchedulerHeartbeat>
    if (!parsed || typeof parsed.at !== 'string') return null
    return { at: parsed.at, pid: typeof parsed.pid === 'number' ? parsed.pid : null }
  } catch {
    return null
  }
}

export function settleTaskKey(date: string): string {
  return `live-paper:paper_settle:${date}`
}

async function settleTaskStatus(date: string): Promise<string | null> {
  try {
    const db = await getDb()
    const res = await db.execute({ sql: 'SELECT status FROM tasks WHERE idempotency_key = ? LIMIT 1', args: [settleTaskKey(date)] })
    return res.rows.length ? String(res.rows[0].status) : null
  } catch {
    return null
  }
}

export interface SettleDeadmanResult {
  checked: boolean
  date: string
  settled: boolean
  status: string | null
  notified: boolean
  reason?: 'BEFORE_DEADLINE' | 'NO_EXPERIMENT' | 'ALREADY_NOTIFIED' | 'CHECK_FAILED'
}

/** 调度器每日只调一次：16:40 后结算任务还没成功，就写一条按日期去重的紧急通知。 */
export async function checkPaperSettleDeadman(now: Date = new Date()): Promise<SettleDeadmanResult> {
  const clock = shanghaiClock(now)
  const date = clock.date
  const base = { date, settled: false, status: null, notified: false }
  if (clock.minutes < SETTLE_DEADLINE_MINUTES) return { ...base, checked: false, reason: 'BEFORE_DEADLINE' }
  try {
    const experiment = await getPaperOperationalExperiment()
    if (!experiment) return { ...base, checked: false, reason: 'NO_EXPERIMENT' }
    const status = await settleTaskStatus(date)
    if (status === 'succeeded') return { ...base, checked: true, settled: true, status }
    const notification = await createNotification({
      id: `paper-deadman-settle:${date}`,
      kind: 'paper_settle_overdue',
      severity: 'critical',
      title: `${date} 模拟盘结算未完成`,
      body: `${SETTLE_DEADLINE_LABEL} 前未收到当日模拟盘结算完成（任务状态：${status || '未入队'}），请检查调度器心跳与任务中心。`,
      deepLink: '/tasks',
    })
    return { ...base, checked: true, status, notified: Boolean(notification) }
  } catch (err) {
    console.error('[ops/health] dead-man 检查失败:', err instanceof Error ? err.message : err)
    return { ...base, checked: false, reason: 'CHECK_FAILED' }
  }
}

export interface SchedulerHealth {
  enabled: boolean
  status: 'ok' | 'stale' | 'missing' | 'disabled'
  heartbeat: (SchedulerHeartbeat & { ageSeconds: number }) | null
  staleAfterSeconds: number
}

export interface PaperDataHealth {
  scheduler: SchedulerHealth
  deadman: {
    date: string
    deadline: string
    expected: boolean
    overdue: boolean
    settleStatus: string | null
  }
  backup: BackupStatus
  snapshots: {
    total: number
    latest: { tradeDate: string; asOf: string; createdAt: string; isDemo: boolean; quality: unknown } | null
  }
  tasks: {
    last24h: Record<string, number>
    recentFailed: Array<{ id: string; type: string; status: string; errorCode: string | null; errorMessage: string | null; finishedAt: string | null }>
  }
  reconciliation: { tradeDate: string; status: string; mismatchCents: number; createdAt: string } | null
}

function parseJsonSafe(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

export async function buildPaperDataHealth(now: Date = new Date()): Promise<PaperDataHealth> {
  const db = await getDb()
  const enabled = liveSchedulerEnabled()
  const hb = await readSchedulerHeartbeat()
  const ageMs = hb ? now.getTime() - new Date(hb.at).getTime() : Infinity
  const stale = enabled && (!hb || ageMs > SCHEDULER_STALE_MS)
  const scheduler: SchedulerHealth = {
    enabled,
    status: !enabled ? 'disabled' : !hb ? 'missing' : stale ? 'stale' : 'ok',
    heartbeat: hb ? { ...hb, ageSeconds: Math.max(0, Math.round(ageMs / 1000)) } : null,
    staleAfterSeconds: Math.round(SCHEDULER_STALE_MS / 1000),
  }

  const clock = shanghaiClock(now)
  const date = clock.date
  const weekday = clock.weekday
  const settleStatus = await settleTaskStatus(date)
  let paperTasksToday = 0
  try {
    const r = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM tasks WHERE idempotency_key LIKE ?',
      args: [`live-paper:%:${date}`],
    })
    paperTasksToday = Number(r.rows[0]?.n ?? 0)
  } catch { paperTasksToday = 0 }
  // 只有当天确实入过模拟盘节奏（工作日 + 调度器跑过）才要求结算；节假日不误报。
  const expected = weekday >= 1 && weekday <= 5 && (settleStatus !== null || paperTasksToday > 0)
  const deadman = {
    date,
    deadline: SETTLE_DEADLINE_LABEL,
    expected,
    overdue: expected && clock.minutes >= SETTLE_DEADLINE_MINUTES && settleStatus !== 'succeeded',
    settleStatus,
  }

  const backup = await getBackupStatus(now)

  let snapshotTotal = 0
  let latestSnapshot: PaperDataHealth['snapshots']['latest'] = null
  try {
    const count = await db.execute('SELECT COUNT(*) AS n FROM paper_snapshots')
    snapshotTotal = Number(count.rows[0]?.n ?? 0)
    const latest = await db.execute(
      'SELECT trade_date, as_of, created_at, is_demo, quality_json FROM paper_snapshots ORDER BY created_at DESC LIMIT 1',
    )
    const row = latest.rows[0]
    if (row) {
      latestSnapshot = {
        tradeDate: String(row.trade_date),
        asOf: String(row.as_of),
        createdAt: String(row.created_at),
        isDemo: Number(row.is_demo) === 1,
        quality: parseJsonSafe(row.quality_json),
      }
    }
  } catch { /* 表缺失视为没有快照 */ }

  const last24h: Record<string, number> = {}
  let recentFailed: PaperDataHealth['tasks']['recentFailed'] = []
  try {
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()
    const stats = await db.execute({
      sql: 'SELECT status, COUNT(*) AS n FROM tasks WHERE created_at >= ? GROUP BY status',
      args: [since],
    })
    for (const row of stats.rows) last24h[String(row.status)] = Number(row.n ?? 0)
    const failed = await db.execute(
      `SELECT id, type, status, error_code, error_message, finished_at
       FROM tasks WHERE status IN ('failed', 'canceled')
       ORDER BY COALESCE(finished_at, created_at) DESC LIMIT 5`,
    )
    recentFailed = failed.rows.map((row) => ({
      id: String(row.id),
      type: String(row.type),
      status: String(row.status),
      errorCode: row.error_code == null ? null : String(row.error_code),
      errorMessage: row.error_message == null ? null : String(row.error_message),
      finishedAt: row.finished_at == null ? null : String(row.finished_at),
    }))
  } catch { /* 任务表异常时返回空统计 */ }

  let reconciliation: PaperDataHealth['reconciliation'] = null
  try {
    const r = await db.execute(
      `SELECT r.trade_date, r.status, r.mismatch_cents, r.created_at
       FROM paper_reconciliations r JOIN paper_accounts a ON a.id = r.account_id
       WHERE a.kind = 'user' ORDER BY r.trade_date DESC, r.created_at DESC LIMIT 1`,
    )
    const row = r.rows[0]
    if (row) {
      reconciliation = {
        tradeDate: String(row.trade_date),
        status: String(row.status),
        mismatchCents: Number(row.mismatch_cents ?? 0),
        createdAt: String(row.created_at),
      }
    }
  } catch { reconciliation = null }

  return {
    scheduler,
    deadman,
    backup,
    snapshots: { total: snapshotTotal, latest: latestSnapshot },
    tasks: { last24h, recentFailed },
    reconciliation,
  }
}
