import { getActiveDbTarget, getDb, resolveDbTarget } from '../db'
import { readDbConfig } from '../db-config'

/** 进程内调度器是否启用（只看环境）。盘中快照只有常驻进程会写。 */
export function liveSchedulerEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.NODE_ENV === 'test') return false
  if (env.NEXT_PHASE === 'phase-production-build') return false
  if (env.VERCEL) return false
  if (env.COCKPIT_DEMO === '1') return false
  if (env.COCKPIT_LIVE_SCHEDULER === '0') return false
  return true
}

/** 当前进程写的是不是本地文件库；调度器只对本地库抓行情。 */
export async function localDbReady(): Promise<boolean> {
  // 已连接的库不会再热切；判断必须以实际连接为准，否则"保存新配置但未重启"的窗口内
  // 会把远端库当成本地库继续写，或反过来让本地任务停摆。
  const active = getActiveDbTarget()
  if (active) {
    if (!active.url.startsWith('file:')) return false
    await getDb()
    return true
  }
  // 尚未建连接时按配置预判；设置页选择的 Turso 也写在 db-config.json。
  let target
  try {
    target = resolveDbTarget(process.env, readDbConfig())
  } catch {
    return false
  }
  if (!target.url.startsWith('file:')) return false
  await getDb()
  return true
}

/**
 * 是否值得读盘中快照：远端库（Vercel/Turso）没有进程内调度器写入，
 * 读到的只会是空表或陈年快照，页面应回退收盘价而不是空转。
 */
export async function liveQuotesAvailable(
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  return liveSchedulerEnabled(env) && localDbReady()
}
