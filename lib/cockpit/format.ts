import { formatClock, toDate } from '../format'
import type { ConfidenceLabel, DataQualityItem, SourceHealth, SourceTier } from './types'

const yuan = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

// Intl 构造器开销不小，且列表/时钟会高频调用；按格式复用实例
const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' })
const weekdayFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  weekday: 'long',
})

/** 分 → 带货币符号的元；持仓总览用整数万/亿压缩。 */
export function formatCny(cents: number, compact = false): string {
  if (!Number.isFinite(cents)) return '—'
  const value = cents / 100
  if (!compact) return `¥${yuan.format(value)}`
  if (Math.abs(value) >= 1e8) return `¥${(value / 1e8).toFixed(2)}亿`
  if (Math.abs(value) >= 1e4) return `¥${(value / 1e4).toFixed(2)}万`
  return `¥${yuan.format(value)}`
}

/** formatCny 对负数是 ¥-1.00，汇总行里读着像笔误，统一成 -¥1.00 / +¥1.00。 */
export function formatSignedCny(cents: number | null | undefined, compact = false): string {
  if (cents == null || !Number.isFinite(cents)) return '—'
  if (cents === 0) return formatCny(0, compact)
  return `${cents > 0 ? '+' : '-'}${formatCny(Math.abs(cents), compact)}`
}

export function formatPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return value.toFixed(2)
}

export function formatSignedPct(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '—'
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(digits)}%`
}

/** 模拟盘以基点记账，展示时统一换算成百分比。 */
export function formatBpPct(bp: number | null | undefined, signed = true): string {
  if (bp == null || !Number.isFinite(bp)) return '—'
  const formatted = formatSignedPct(bp / 100)
  return signed ? formatted : formatted.replace(/^\+/, '')
}

export function formatYi(value: number): string {
  if (!Number.isFinite(value)) return '—'
  return `${Math.round(value).toLocaleString('zh-CN')} 亿`
}

/** 大额亿元值改用万亿，避免「21,437 亿」这类需要数位的写法。 */
export function formatYiCompact(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const rounded = Math.round(value)
  // 先取整再比阈值：9999.6 会显示成「10,000 亿」，与万亿单位自相矛盾。
  if (Math.abs(rounded) >= 10000) return `${(value / 10000).toFixed(2)} 万亿`
  return `${rounded.toLocaleString('zh-CN')} 亿`
}

/** 行情时间距今；停更的快照说“行情距今”，别把收盘后的时长读成实时延迟。 */
export function formatQuoteAge(seconds: number, fresh: boolean): string {
  if (!Number.isFinite(seconds)) return '行情时间 —'
  const label = fresh ? '延迟' : '行情距今'
  const safe = Math.max(0, seconds)
  if (safe < 60) return `${label} ${Math.round(safe)} 秒`
  if (safe < 3600) return `${label} ${Math.round(safe / 60)} 分钟`
  if (safe < 86400) return `${label} ${Math.round(safe / 360) / 10} 小时`
  return `${label} ${Math.round(safe / 8640) / 10} 天`
}

export function formatDateCn(date: string): string {
  const d = new Date(`${date}T12:00:00+08:00`)
  if (Number.isNaN(d.getTime())) return date
  return `${d.getUTCFullYear()}年${String(d.getUTCMonth() + 1).padStart(2, '0')}月${String(d.getUTCDate()).padStart(2, '0')}日 ${weekdayFmt.format(d)}`
}

export function todayShanghai(): string {
  return dateFmt.format(new Date())
}

/** 带时间戳的字段按上海日期展示；直接 slice(0,10) 会把凌晨公告标成前一天。 */
export function dateShanghai(value?: string): string {
  const d = toDate(value)
  return d ? dateFmt.format(d) : ''
}

/** 交易日期本身已是上海日期，避免用本地时区再转一次。 */
export function formatShortDate(date: string): string {
  return date.slice(5).replace('-', '/')
}

export function formatTime(iso?: string): string {
  return formatClock(iso, '—')
}

/** 当天的时刻只显示时分；跨日的快照补上日期，免得昨日盘中价被当成今日。 */
export function formatTimeWithDate(iso?: string): string {
  const d = toDate(iso)
  if (!d) return '—'
  const date = dateFmt.format(d)
  const time = formatClock(d)
  return date === dateFmt.format(new Date()) ? time : `${formatShortDate(date)} ${time}`
}

export function confidenceLabel(score: number): ConfidenceLabel {
  if (score < 0.55) return '低'
  if (score <= 0.75) return '中'
  return '高'
}

export function tierLabel(tier: SourceTier): string {
  return ['T0 官方', 'T1 持牌', 'T2 聚合', 'T3 社交'][tier] || '未知来源'
}

export function thesisStatusLabel(status: string): string {
  return {
    active: '论证中',
    strengthened: '证据增强',
    weakened: '出现反证',
    broken: '论点失效',
    review_due: '待复核',
  }[status] || status
}

export function taskStatusLabel(status: string): string {
  return {
    queued: '排队中',
    running: '运行中',
    succeeded: '已完成',
    failed: '失败',
    canceled: '已取消',
  }[status] || status
}

export function formatCost(micros: number): string {
  if (!micros) return '¥0.0000'
  return `¥${(micros / 1e6).toFixed(4)}`
}

/** 任务中心数据源模块的一行摘要：未接入的源不计入“正常”分母，避免被读成故障。 */
export function sourceHealthHint(sources: SourceHealth[]): string {
  if (sources.length === 0) return '暂无数据'
  let ok = 0
  let issue = 0
  let demo = 0
  let inactive = 0
  for (const source of sources) {
    if (source.status === 'ok') ok += 1
    else if (source.status === 'error' || source.status === 'stale') issue += 1
    else if (source.status === 'demo') demo += 1
    else inactive += 1
  }
  if (issue > 0) return `${issue} 个需注意`
  if (demo > 0) return '含示例数据'
  const connected = sources.length - inactive
  if (connected === 0) return '尚未接入'
  return inactive > 0 ? `${ok}/${connected} 正常 · ${inactive} 未接入` : `${ok}/${connected} 正常`
}

export interface SourceHealthAlert {
  tone: 'error' | 'stale' | 'demo'
  text: string
}

/** 页脚紧凑告警：仅异常、滞后或示例数据时出现；正常或仅未接入不占位置。 */
export function sourceHealthAlert(sources: SourceHealth[]): SourceHealthAlert | null {
  let error = 0
  let stale = 0
  let demo = 0
  for (const source of sources) {
    if (source.status === 'error') error += 1
    else if (source.status === 'stale') stale += 1
    else if (source.status === 'demo') demo += 1
  }
  const issue = error + stale
  if (issue > 0) return { tone: error > 0 ? 'error' : 'stale', text: `${issue} 个数据源需注意` }
  if (demo > 0) return { tone: 'demo', text: '数据源含示例数据' }
  return null
}

/** 简报数据质量折叠条的摘要；标题已写「本期简报数据质量」，不再重复「简报」。 */
export function briefQualityHint(items: DataQualityItem[]): string {
  const issues = items.filter(
    (item) => item.status === 'error' || item.status === 'stale',
  ).length
  return issues > 0 ? `${issues} 项需注意` : ''
}
