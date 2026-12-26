/**
 * A 股与美股的交易时段（按各自的交易所时区判断，自动处理夏令时）。
 * 只负责“什么时候抓”，不碰行情与数据库；节假日不单独排除，
 * 休市日的快照会重复落在同一 trade_time 上，由写入方幂等覆盖。
 */

import type { TaskType } from './types'

const MINUTE_MS = 60_000

export type ASharePhase = 'preopen' | 'morning' | 'lunch' | 'afternoon' | 'postclose' | 'closed'

export interface MarketClock {
  /** 交易所当地时间 YYYY-MM-DD。 */
  date: string
  /** 0=周日 … 6=周六。 */
  weekday: number
  /** 当日分钟数。 */
  minutes: number
  /** 当日秒数（0-59）。 */
  seconds: number
}

const SHANGHAI_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

const NEW_YORK_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

function clockOf(formatter: Intl.DateTimeFormat, now: Date): MarketClock {
  const parts = formatter.formatToParts(now)
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || ''
  const date = `${value('year')}-${value('month')}-${value('day')}`
  return {
    date,
    weekday: new Date(`${date}T00:00:00Z`).getUTCDay(),
    minutes: Number(value('hour')) * 60 + Number(value('minute')),
    seconds: Number(value('second')) || 0,
  }
}

export function shanghaiClock(now = new Date()): MarketClock {
  return clockOf(SHANGHAI_PARTS, now)
}

export function newYorkClock(now = new Date()): MarketClock {
  return clockOf(NEW_YORK_PARTS, now)
}

const PREOPEN = 9 * 60 + 15
const OPEN = 9 * 60 + 30
const MORNING_END = 11 * 60 + 30
const AFTERNOON_OPEN = 13 * 60
const CLOSE = 15 * 60
const POSTCLOSE_END = 15 * 60 + 30

/**
 * 收盘链路（行情入库 → 驾驶舱分析）的触发时间。
 * 免费源在 15:30 后已有完整收盘快照，15:35 起就能出简报；Tushare 的 16:00 守卫仍独立保留。
 */
export const DAILY_CLOSE_MINUTES = 15 * 60 + 35

export function aSharePhase(now = new Date()): ASharePhase {
  const { weekday, minutes } = shanghaiClock(now)
  if (weekday === 0 || weekday === 6) return 'closed'
  if (minutes >= PREOPEN && minutes < OPEN) return 'preopen'
  if (minutes >= OPEN && minutes < MORNING_END) return 'morning'
  if (minutes >= MORNING_END && minutes < AFTERNOON_OPEN) return 'lunch'
  if (minutes >= AFTERNOON_OPEN && minutes < CLOSE) return 'afternoon'
  if (minutes >= CLOSE && minutes < POSTCLOSE_END) return 'postclose'
  return 'closed'
}

const DAY_MS = 24 * 60 * MINUTE_MS

/**
 * 距下一个时段边界（开盘/午休/收盘等）的毫秒数。
 * 自动刷新把等待截断到边界，避免午休或盘前的长空档把开盘拖晚一整拍。
 */
export function msUntilNextPhaseBoundary(now = new Date()): number {
  const { weekday, minutes, seconds } = shanghaiClock(now)
  const msOfDay = (minutes * 60 + seconds) * 1000
  const at = (minute: number) => minute * MINUTE_MS
  if (weekday === 0 || weekday === 6) {
    const daysAhead = weekday === 6 ? 2 : 1
    return daysAhead * DAY_MS + at(PREOPEN) - msOfDay
  }
  if (msOfDay < at(PREOPEN)) return at(PREOPEN) - msOfDay
  if (msOfDay < at(OPEN)) return at(OPEN) - msOfDay
  if (msOfDay < at(MORNING_END)) return at(MORNING_END) - msOfDay
  if (msOfDay < at(AFTERNOON_OPEN)) return at(AFTERNOON_OPEN) - msOfDay
  if (msOfDay < at(CLOSE)) return at(CLOSE) - msOfDay
  if (msOfDay < at(POSTCLOSE_END)) return at(POSTCLOSE_END) - msOfDay
  let daysAhead = 1
  let dow = (weekday + 1) % 7
  while (dow === 0 || dow === 6) {
    daysAhead += 1
    dow = (dow + 1) % 7
  }
  return daysAhead * DAY_MS + at(PREOPEN) - msOfDay
}

const US_OPEN = 9 * 60 + 30
/** 收盘后多抓 20 分钟，等延迟行情追上收盘价。 */
const US_GRACE_END = 16 * 60 + 20

export function usSessionActive(now = new Date()): boolean {
  const { weekday, minutes } = newYorkClock(now)
  return weekday >= 1 && weekday <= 5 && minutes >= US_OPEN && minutes < US_GRACE_END
}

const QUOTE_ACTIVE_MS = 1 * MINUTE_MS
const QUOTE_POSTCLOSE_MS = 5 * MINUTE_MS
const OVERSEAS_US_MS = 15 * MINUTE_MS
const OVERSEAS_A_SHARE_MS = 30 * MINUTE_MS
const OVERSEAS_IDLE_MS = 60 * MINUTE_MS

export interface LivePlan {
  phase: ASharePhase
  usActive: boolean
  /** A 股快照最小间隔；null 表示当前时段不抓。 */
  quoteIntervalMs: number | null
  overseasIntervalMs: number
}

export function livePlan(now = new Date()): LivePlan {
  const phase = aSharePhase(now)
  const usActive = usSessionActive(now)
  // 集合竞价没有连续成交价，09:30 开盘后才开始抓。
  const quoteIntervalMs = phase === 'morning' || phase === 'afternoon'
    ? QUOTE_ACTIVE_MS
    : phase === 'postclose'
      ? QUOTE_POSTCLOSE_MS
      : null
  const overseasIntervalMs = usActive
    ? OVERSEAS_US_MS
    : phase !== 'closed'
      ? OVERSEAS_A_SHARE_MS
      : OVERSEAS_IDLE_MS
  return { phase, usActive, quoteIntervalMs, overseasIntervalMs }
}

export function shouldQueueDailyClose(now = new Date()): boolean {
  const { weekday, minutes } = shanghaiClock(now)
  return weekday >= 1 && weekday <= 5 && minutes >= DAILY_CLOSE_MINUTES
}

/**
 * 模拟盘每日节奏（Asia/Shanghai）。补跑只补队列，不补成交：
 * 09:15 之后到达的盘前任务由影子执行自行拒绝。
 */
const PAPER_STEPS: Array<{ type: TaskType; at: number }> = [
  { type: 'paper_preopen_check', at: 8 * 60 + 30 },
  { type: 'paper_cutoff', at: 9 * 60 + 15 },
  { type: 'paper_settle', at: 16 * 60 + 20 },
  { type: 'paper_position_scan', at: 16 * 60 + 20 },
  { type: 'paper_reconcile', at: 16 * 60 + 30 },
  { type: 'paper_review_daily', at: 17 * 60 },
  { type: 'paper_evaluate_outcomes', at: 17 * 60 + 15 },
  { type: 'paper_agent_outcomes', at: 17 * 60 + 20 },
  { type: 'paper_cards_next_day', at: 17 * 60 + 30 },
  { type: 'paper_agent_plan', at: 17 * 60 + 35 },
]

const WEEKLY_REVIEW = 10 * 60

/**
 * 投资顾问盘中交易检查点：每个槽位只在自己的时间窗内到期，窗一关就不再入队，
 * 午后才启动的进程不会拿过期快照去补跑上午的槽位。
 */
const INTRADAY_WINDOWS: Array<{ slot: string; start: number; end: number }> = [
  { slot: '10:00', start: 10 * 60, end: 11 * 60 },
  { slot: '11:00', start: 11 * 60, end: MORNING_END },
  { slot: '13:30', start: 13 * 60 + 30, end: 14 * 60 + 30 },
  { slot: '14:30', start: 14 * 60 + 30, end: CLOSE },
]

export const INTRADAY_SLOTS: readonly string[] = INTRADAY_WINDOWS.map((w) => w.slot)

function intradaySlotAtMinutes(minutes: number): string | null {
  const hit = INTRADAY_WINDOWS.find((w) => minutes >= w.start && minutes < w.end)
  return hit ? hit.slot : null
}

/** 当前时刻所属的盘中槽位；非交易日或不在任何窗口内返回 null。 */
export function intradaySlotAt(now = new Date()): string | null {
  const { weekday, minutes } = shanghaiClock(now)
  if (weekday === 0 || weekday === 6) return null
  return intradaySlotAtMinutes(minutes)
}

export interface PaperDueStep {
  type: TaskType
  tradeDate: string
  /** 仅 paper_intraday：所属盘中检查点（HH:MM）。 */
  slot?: string
}

/** 周复盘归属的最近一个周六（含当天）；周日与工作日都回退到本周六。 */
export function weeklyPeriodEnd(date: string): string {
  const d = new Date(`${date}T00:00:00Z`)
  const weekday = d.getUTCDay()
  d.setUTCDate(d.getUTCDate() - (weekday === 6 ? 0 : (weekday + 1) % 7))
  return d.toISOString().slice(0, 10)
}

/** 周复盘按周期末幂等，工作日补跑同一周不会每天重算；盘中槽位按槽位幂等。 */
export function paperStepKey(step: PaperDueStep): string {
  if (step.type === 'paper_intraday') return `live-paper:paper_intraday:${step.tradeDate}:${step.slot || ''}`
  const date = step.type === 'paper_review_weekly' ? weeklyPeriodEnd(step.tradeDate) : step.tradeDate
  return `live-paper:${step.type}:${date}`
}

export function paperStepsDue(now = new Date()): PaperDueStep[] {
  const { weekday, minutes, date } = shanghaiClock(now)
  // 周复盘按周期末周六幂等；周末/工作日都入队，才能在错过周六后补上同一周。
  const weekly: PaperDueStep[] = minutes >= WEEKLY_REVIEW ? [{ type: 'paper_review_weekly', tradeDate: date }] : []
  if (weekday === 6 || weekday === 0) return weekly
  const slot = intradaySlotAtMinutes(minutes)
  const intraday: PaperDueStep[] = slot ? [{ type: 'paper_intraday', tradeDate: date, slot }] : []
  return [
    ...PAPER_STEPS
      .filter((step) => minutes >= step.at)
      .map((step) => ({ type: step.type, tradeDate: date })),
    ...intraday,
    ...weekly,
  ]
}

/**
 * 运维节奏（Asia/Shanghai）：每日 18:05 备份本地库，18:10 起检查月度恢复演练。
 * 备份与演练都是按日期/月份幂等入队，错过当天可在之后的任意一天补跑。
 */
const OPS_BACKUP_MINUTES = 18 * 60 + 5
const OPS_DRILL_MINUTES = 18 * 60 + 10

export interface OpsDueStep {
  type: 'db_backup' | 'db_restore_drill'
  /** 备份为交易日日期 YYYY-MM-DD，演练为月份 YYYY-MM。 */
  period: string
  /** 任务幂等键：备份按天、演练按月。 */
  key: string
}

export function opsStepsDue(now = new Date()): OpsDueStep[] {
  const { minutes, date } = shanghaiClock(now)
  const steps: OpsDueStep[] = []
  if (minutes >= OPS_BACKUP_MINUTES) {
    steps.push({ type: 'db_backup', period: date, key: `live-ops:db_backup:${date}` })
  }
  if (minutes >= OPS_DRILL_MINUTES) {
    const month = date.slice(0, 7)
    steps.push({ type: 'db_restore_drill', period: month, key: `live-ops:db_restore_drill:${month}` })
  }
  return steps
}
