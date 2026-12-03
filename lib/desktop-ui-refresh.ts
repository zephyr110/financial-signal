/**
 * 桌面端界面刷新节奏：与行情调度器同频，所有面板在同一拍重读本地库。
 * 只存在于桌面壳（preload 暴露 IPC），Web 端保持原有行为与 Turso 读取量。
 */

import { aSharePhase, msUntilNextPhaseBoundary } from './cockpit/market-hours'

export type UiRefreshInterval = 'auto' | '30' | '60' | '300'

export interface UiRefreshConfig {
  enabled: boolean
  interval: UiRefreshInterval
}

export const DEFAULT_UI_REFRESH: UiRefreshConfig = { enabled: true, interval: 'auto' }

/** 设置弹窗保存后广播；Provider 立即换挡，无需等下次启动。 */
export const UI_REFRESH_CHANGED_EVENT = 'fs:ui-refresh-changed'

export const UI_REFRESH_OPTIONS: Array<{ value: UiRefreshInterval; label: string }> = [
  { value: 'auto', label: '跟随行情（交易时段 1 分钟，其余 5 分钟）' },
  { value: '30', label: '30 秒' },
  { value: '60', label: '1 分钟' },
  { value: '300', label: '5 分钟' },
]

/** 白名单直接由选项派生，新增间隔时不会只改一处导致设置被回落。 */
export const UI_REFRESH_INTERVALS: UiRefreshInterval[] = UI_REFRESH_OPTIONS.map((option) => option.value)

const ACTIVE_MS = 60_000
const IDLE_MS = 5 * 60_000

/** 自动挡只在连续竞价时段加快；午休、收盘后与周末回落到 5 分钟。 */
export function uiRefreshIntervalMs(config: UiRefreshConfig, now = new Date()): number | null {
  if (!config.enabled) return null
  if (config.interval === 'auto') {
    const phase = aSharePhase(now)
    const base = phase === 'morning' || phase === 'afternoon' ? ACTIVE_MS : IDLE_MS
    // 长空档不能跨过时段边界，否则开盘/午后要晚一整拍才提速
    return Math.max(1000, Math.min(base, msUntilNextPhaseBoundary(now)))
  }
  const seconds = Number(config.interval)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

/** 容忍旧配置/异常 IPC 返回值：未知间隔回落到自动，缺省开启。 */
export function normalizeUiRefreshConfig(raw: unknown): UiRefreshConfig {
  const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const interval = UI_REFRESH_INTERVALS.includes(record.interval as UiRefreshInterval)
    ? record.interval as UiRefreshInterval
    : DEFAULT_UI_REFRESH.interval
  return { enabled: record.enabled !== false, interval }
}
