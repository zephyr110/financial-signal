/**
 * 数据管线任务状态机（P1.1）。
 *
 * 每次 cron 调用记录一条 pipeline_run：start → running → success|failed。
 * batch_id 相同视为同一批次的失败重试（retry_count 递增），供调度层判断
 * 是否跳过空转、以及 /api/health 聚合展示 24h 各段成功率/耗时。
 */
import { getDb } from './db';
import { cachedRead, clearReadCache, readCacheKey, READ_CACHE_TTL } from './read-cache';
import { sanitizeErrorMessage } from './safe-json';

export const PIPELINE_JOBS = [
  'fetch',
  'analyze',
  'deep-analyze',
  'event-threads',
  'fetch-market',
] as const;
export type PipelineJob = (typeof PIPELINE_JOBS)[number];

function rowId(value: unknown): number {
  if (value == null) return 0;
  return typeof value === 'bigint' ? Number(value) : Number(value);
}

/**
 * 缺省批次标识：小时时间窗（QStash 每 30 分钟触发 → 每小时至多 2 个批次）。
 * 调用方可通过 ?batch= 覆盖（QStash 消息 ID）。
 */
export function defaultBatchId(now = new Date()): string {
  return now.toISOString().slice(0, 13);
}

/** SQLite 的 datetime('now') 与 JS ISO 串并存；统一按 UTC 解析。 */
function parseDbTime(value: unknown): number | null {
  if (value == null) return null;
  const text = String(value);
  const t = new Date(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`).getTime();
  return Number.isNaN(t) ? null : t;
}

/** 进程崩溃会留下 running 行；超过 6h 仍未收尾的一律视为失败。 */
export const STALE_PIPELINE_RUN_MS = 6 * 60 * 60 * 1000;

/** 读状态时超过这个时长仍为 running 的视为运行被中断；正常单次 job 远短于此。 */
export const STALE_RUNNING_FAILURE_MS = 15 * 60 * 1000;

/**
 * 把陈旧的 running 行收尾为 failed，健康统计才不会把它们算成永远在跑。
 * 逐行按 UTC 解析而不是 SQL 字符串比较：两种时间格式混存时字典序不可靠。
 */
export async function reapStalePipelineRuns(
  maxAgeMs = STALE_PIPELINE_RUN_MS,
  now = new Date()
): Promise<number> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT id, started_at FROM pipeline_run WHERE status = 'running'`,
  });
  const cutoff = now.getTime() - maxAgeMs;
  let reaped = 0;
  for (const row of result.rows) {
    const startedAt = parseDbTime(row.started_at);
    if (startedAt == null || startedAt >= cutoff) continue;
    const update = await db.execute({
      sql: `UPDATE pipeline_run SET status = 'failed', finished_at = ?, error = ?
            WHERE id = ? AND status = 'running'`,
      args: [now.toISOString(), 'stale: run never completed', row.id],
    });
    reaped += Number(update.rowsAffected || 0);
  }
  if (reaped > 0) clearReadCache('latestJobRun|');
  return reaped;
}

export async function startPipelineRun(jobName: PipelineJob, batchId: string): Promise<number> {
  // 同一个 job 再次启动时顺手清理崩溃遗留的 running 行；这里已在用 DB，
  // 不放进 instrumentation 启动期，避免抢先建库破坏桌面欢迎页的门控。
  await reapStalePipelineRuns();
  const db = await getDb();
  const prior = await db.execute({
    sql: 'SELECT COUNT(*) as n FROM pipeline_run WHERE job_name = ? AND batch_id = ?',
    args: [jobName, batchId],
  });
  const retryCount = Number(prior.rows[0]?.n || 0);
  const result = await db.execute({
    sql: `INSERT INTO pipeline_run (job_name, batch_id, retry_count, status, started_at)
          VALUES (?, ?, ?, 'running', ?)`,
    args: [jobName, batchId, retryCount, new Date().toISOString()],
  });
  clearReadCache('latestJobRun|');
  return rowId(result.lastInsertRowid);
}

export async function finishPipelineRun(
  runId: number,
  { ok, items = null, error = null }: { ok: boolean; items?: number | null; error?: string | null }
): Promise<void> {
  if (!runId) return;
  const db = await getDb();
  // 上游响应原文可能带 URL / 主机名 / key 片段，落库前先脱敏。
  const safeError = error == null ? null : sanitizeErrorMessage(error).slice(0, 500);
  await db.execute({
    sql: 'UPDATE pipeline_run SET status = ?, finished_at = ?, items_processed = ?, error = ? WHERE id = ?',
    args: [ok ? 'success' : 'failed', new Date().toISOString(), items, safeError, runId],
  });
  clearReadCache('latestJobRun|');
}

/**
 * 距该 job 最近一次成功运行的时间间隔是否 < minIntervalMs。
 * 用于重型端点节流（回测全量重建、事件线索 LLM 检测）：
 * 调度频率（如 QStash 每 30 分钟）远高于任务需要的频率时，
 * 跳过未到间隔的调用，避免行读取/LLM 用量被高频调度推爆。
 */
export async function isJobFresh(jobName: PipelineJob, minIntervalMs: number): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT finished_at FROM pipeline_run
          WHERE job_name = ? AND status = 'success'
          ORDER BY finished_at DESC LIMIT 1`,
    args: [jobName],
  });
  const finishedAt = parseDbTime(result.rows[0]?.finished_at);
  return finishedAt != null && Date.now() - finishedAt < minIntervalMs;
}

/** 最近一次成功是否发生在 sinceMs 之后；用于“当日收盘后已抓过”这类日历语义。 */
export async function isJobFreshSince(jobName: PipelineJob, sinceMs: number): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT finished_at FROM pipeline_run
          WHERE job_name = ? AND status = 'success'
          ORDER BY finished_at DESC LIMIT 1`,
    args: [jobName],
  });
  const finishedAt = parseDbTime(result.rows[0]?.finished_at);
  return finishedAt != null && finishedAt >= sinceMs;
}

/**
 * 最近一次运行不是成功且仍在退避窗口内。
 * 上游持续故障时调度器每个 tick 都会来问一次；退避窗口必须短于调度周期，
 * 否则下一个 tick 略早于整窗口时又被跳过，重试被拖到再下一轮。
 * 失败从 finished_at 起算（「失败后」的间隔），running 没有 finished_at 时用 started_at 防并发。
 */
export async function isJobBackingOff(
  jobName: PipelineJob,
  minIntervalMs: number
): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT status, started_at, finished_at FROM pipeline_run
          WHERE job_name = ? ORDER BY started_at DESC LIMIT 1`,
    args: [jobName],
  });
  const row = result.rows[0];
  if (!row || row.status === 'success') return false;
  const anchor = row.status === 'running'
    ? parseDbTime(row.started_at)
    : parseDbTime(row.finished_at) ?? parseDbTime(row.started_at);
  return anchor != null && Date.now() - anchor < minIntervalMs;
}

/**
 * 失败后的最短重试间隔。调度器每 30 分钟一轮：取半周期，
 * 从 finished_at 起算才能保证下一个 30 分钟 tick 一定已过退避窗。
 */
export const PIPELINE_FAILURE_BACKOFF_MS = 15 * 60 * 1000;

/** 事件线索生成成功后 6h 内不重复调 LLM。 */
export const EVENT_THREADS_FRESH_MS = 6 * 60 * 60 * 1000;

export type PipelineSkipReason = 'fresh' | 'backoff';

/** cron 与新闻任务共用的跳过闸门，顺序固定：先新鲜度，再失败退避。 */
export async function pipelineSkipReason(
  jobName: PipelineJob,
  freshMs: number,
  backoffMs = PIPELINE_FAILURE_BACKOFF_MS,
): Promise<PipelineSkipReason | null> {
  if (await isJobFresh(jobName, freshMs)) return 'fresh';
  if (await isJobBackingOff(jobName, backoffMs)) return 'backoff';
  return null;
}

export interface LatestPipelineRun {
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

async function loadLatestJobRun(jobName: PipelineJob): Promise<LatestPipelineRun | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT status, started_at, finished_at, error FROM pipeline_run
          WHERE job_name = ? ORDER BY started_at DESC LIMIT 1`,
    args: [jobName],
  });
  const row = result.rows[0];
  if (!row) return null;
  const startedAt = row.started_at == null ? null : String(row.started_at);
  const status = String(row.status || '');
  const startedMs = parseDbTime(row.started_at);
  // 强杀/断电留下的 running 行不会自己收尾；读侧按超时归一成 failed，
  // 否则界面只认 failed，用户看到的是「暂无数据」而不是失败提示。
  if (status === 'running' && startedMs != null && Date.now() - startedMs > STALE_RUNNING_FAILURE_MS) {
    return {
      status: 'failed',
      startedAt,
      finishedAt: null,
      error: '任务运行超时未完成（可能被中断）',
    };
  }
  return {
    status,
    startedAt,
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
    error: row.error == null ? null : sanitizeErrorMessage(String(row.error)),
  };
}

/** 某 job 最近一次运行（含失败），供界面解释「为什么没有数据」与显示失败原因。 */
export async function getLatestJobRun(jobName: PipelineJob): Promise<LatestPipelineRun | null> {
  return cachedRead(
    readCacheKey(['latestJobRun', jobName]),
    READ_CACHE_TTL.jobStatus,
    () => loadLatestJobRun(jobName),
  );
}

const PIPELINE_FAILURE_RECORDED = Symbol('pipelineFailureRecorded');

/** 异常是否已成功写入 pipeline_run 的 failed 行；调用方据此区分业务失败与基础设施故障。 */
export function isRecordedPipelineFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as any)[PIPELINE_FAILURE_RECORDED] === true;
}

function markRecordedPipelineFailure(error: unknown): Error {
  if (error instanceof Error) {
    try {
      (error as any)[PIPELINE_FAILURE_RECORDED] = true;
    } catch { /* 冻结的 Error 走下面包装 */ }
    if (isRecordedPipelineFailure(error)) return error;
    const wrapped = new Error(error.message);
    wrapped.name = error.name;
    (wrapped as any)[PIPELINE_FAILURE_RECORDED] = true;
    return wrapped;
  }
  const wrapped = new Error(String(error));
  (wrapped as any)[PIPELINE_FAILURE_RECORDED] = true;
  return wrapped;
}

/**
 * 包裹一次管线任务：开始写状态 → 执行 → 成功/失败写终态。
 * getItems 从任务返回值提取处理条数（无则记 null）。
 * 失败时若终态落库失败，原样抛出且不带标记，让上层按基础设施异常重试。
 */
export async function withPipelineRun<T>(
  jobName: PipelineJob,
  batchId: string,
  fn: () => Promise<T>,
  getItems?: (result: T) => number | null
): Promise<T> {
  const runId = await startPipelineRun(jobName, batchId);
  try {
    const result = await fn();
    await finishPipelineRun(runId, { ok: true, items: getItems ? getItems(result) : null });
    return result;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    try {
      await finishPipelineRun(runId, { ok: false, error: msg.slice(0, 500) });
    } catch (recordError) {
      console.error(
        '[pipeline] failed to record run failure:',
        recordError instanceof Error ? recordError.message : recordError,
      );
      throw error;
    }
    throw markRecordedPipelineFailure(error);
  }
}

interface PipelineJobHealth {
  job_name: string;
  runs: number;
  successes: number;
  failures: number;
  success_rate: number | null;
  avg_duration_s: number | null;
  last_error: string | null;
}

/**
 * 最近 N 小时各段聚合（/api/health 数据源）。
 */
export async function getPipelineHealth(hours = 24): Promise<{
  hours: number;
  jobs: PipelineJobHealth[];
  total: { runs: number; successes: number; failures: number; success_rate: number | null };
}> {
  const db = await getDb();
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  const result = await db.execute({
    sql: `SELECT job_name,
                 COUNT(*) as runs,
                 SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as successes,
                 SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failures,
                 ROUND(AVG(CASE WHEN finished_at IS NOT NULL
                          THEN (julianday(finished_at) - julianday(started_at)) * 86400 END), 1) as avg_duration_s,
                 MAX(CASE WHEN status = 'failed' THEN error END) as last_error
          FROM pipeline_run
          WHERE started_at >= ?
          GROUP BY job_name
          ORDER BY job_name`,
    args: [since],
  });
  const jobs = result.rows.map((r) => {
    const runs = Number(r.runs || 0);
    const successes = Number(r.successes || 0);
    return {
      job_name: r.job_name,
      runs,
      successes,
      failures: Number(r.failures || 0),
      success_rate: runs > 0 ? Math.round((successes / runs) * 1000) / 10 : null,
      avg_duration_s: r.avg_duration_s != null ? Number(r.avg_duration_s) : null,
      last_error: r.last_error,
    };
  });
  const runs = jobs.reduce((s, j) => s + j.runs, 0);
  const successes = jobs.reduce((s, j) => s + j.successes, 0);
  return {
    hours,
    jobs,
    total: {
      runs,
      successes,
      failures: runs - successes,
      success_rate: runs > 0 ? Math.round((successes / runs) * 1000) / 10 : null,
    },
  };
}
