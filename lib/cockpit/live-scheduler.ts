import { getDb } from '../db'
import { isChinaMarketOpen } from '../china-calendar'
import { liveSchedulerEnabled, localDbReady } from './live-mode'
import { refreshOverseasQuotes } from '../desk/overseas'
import {
  livePlan,
  opsStepsDue,
  paperStepKey,
  paperStepsDue,
  shanghaiClock,
  shouldQueueDailyClose,
  type OpsDueStep,
  type PaperDueStep,
} from './market-hours'
import { checkPaperSettleDeadman, SETTLE_DEADLINE_MINUTES, writeSchedulerHeartbeat } from '../ops/health'
import { ingestMarginIfPublished } from './sources/margin'
import { refreshLiveQuotes } from './sources/live-quotes'
import { enqueueTask, scheduleTaskDrain } from './tasks'
import { enqueueNewsPipeline } from './news-pipeline'

/**
 * 进程内调度器：随 Next 服务启动，30 秒一次 tick。
 * 白天抓 A 股快照，美股时段刷新外盘；08:40 起抓前一交易日两融；
 * 15:35 排队收盘、简报、板块行情与驾驶舱分析；本地 SQLite 下每 30 分钟跑新闻抓取/分析；
 * 18:05 入队每日数据库备份，18:10 起检查月度恢复演练；16:40 后检查当日模拟盘结算是否完成。
 * 桌面端由 Electron 调度器调同一入队端点，避免重复又保持同一套逻辑。
 */

const TICK_MS = 30_000
const START_DELAY_MS = 5_000
/** 收盘链路失败重试：首次 5 分钟，之后逐次翻倍，封顶 1 小时。 */
const DAILY_RETRY_BASE_MS = 5 * 60_000
const DAILY_RETRY_MAX_MS = 60 * 60_000
/** 交易所 T-1 两融在下一交易日开市前公布；08:40 起试抓，未更新每 5 分钟重试到 09:30。 */
const MARGIN_START_MINUTES = 8 * 60 + 40
const MARGIN_END_MINUTES = 9 * 60 + 30
const MARGIN_RETRY_MS = 5 * 60_000
const NEWS_INTERVAL_MS = 30 * 60_000
const SINGLETON_KEY = '__cockpitLiveScheduler'
/** 调度器心跳：60 秒写一次，超过 5 分钟未更新由数据健康页判为过期。 */
const HEARTBEAT_INTERVAL_MS = 60_000

export { liveSchedulerEnabled }

/**
 * 一次 daily_close 完成行情、公告与简报，再补板块行情快照和驾驶舱。
 * 桌面端也走这条链路：Electron 的 cockpit-daily 依赖 Tushare token，
 * 打包版从 Finder 启动拿不到，靠它会整天不更新板块行情与简报。
 */
async function queueDailyCloseAnalysis(tradeDate: string): Promise<void> {
  const close = await enqueueTask({
    type: 'daily_close',
    params: { tradeDate },
    idempotencyKey: `live-close:v2:${tradeDate}`,
  })
  const market = await enqueueTask({
    type: 'market_snapshot',
    params: {},
    idempotencyKey: `live-market:${tradeDate}`,
  })
  const desk = await enqueueTask({
    type: 'desk_tick',
    params: {},
    idempotencyKey: `live-desk:${tradeDate}`,
  })
  if ([close, market, desk].some((task) => task.status === 'queued' || task.status === 'running')) {
    scheduleTaskDrain()
  }
}

/** 入队成功不等于抓取成功；收盘任务后来失败时当天还要再排一次（enqueueTask 会把 failed 重置为 queued）。 */
async function closeTasksFailed(tradeDate: string): Promise<boolean> {
  const db = await getDb()
  const r = await db.execute({
    sql: 'SELECT status FROM tasks WHERE idempotency_key IN (?, ?, ?, ?)',
    args: [
      `live-close:${tradeDate}`,
      `live-close:v2:${tradeDate}`,
      `live-market:${tradeDate}`,
      `live-desk:${tradeDate}`,
    ],
  })
  return r.rows.some((row) => row.status === 'failed' || row.status === 'canceled')
}

const PAPER_RETRY_MS = 10 * 60_000
const PAPER_MAX_RETRIES = 3
/** 同一天同一步失败的退避状态；进程重启后重新计。 */
const paperRetry = new Map<string, { failures: number; nextAt: number }>()

/** 模拟盘节奏按日期幂等入队；失败任务 10 分钟后再试，最多 3 次。 */
async function queuePaperRhythm(steps: PaperDueStep[], at: Date): Promise<void> {
  if (!steps.length) return
  const db = await getDb()
  for (const step of steps) {
    const key = paperStepKey(step)
    const existing = await db.execute({
      sql: 'SELECT status FROM tasks WHERE idempotency_key = ? LIMIT 1',
      args: [key],
    })
    const status = existing.rows.length ? String(existing.rows[0].status) : ''
    if (status === 'succeeded' || status === 'queued' || status === 'running') continue
    if (status === 'failed' || status === 'canceled') {
      const state = paperRetry.get(key)
      if (state && (state.failures >= PAPER_MAX_RETRIES || at.getTime() < state.nextAt)) continue
      paperRetry.set(key, {
        failures: (state?.failures ?? 0) + 1,
        nextAt: at.getTime() + PAPER_RETRY_MS,
      })
    }
    const task = await enqueueTask({
      type: step.type,
      params: step.slot ? { tradeDate: step.tradeDate, slot: step.slot } : { tradeDate: step.tradeDate },
      idempotencyKey: key,
    })
    if (task.status === 'queued' || task.status === 'running') scheduleTaskDrain()
  }
}

const OPS_RETRY_MS = 10 * 60_000
const OPS_MAX_RETRIES = 3
/** 运维步骤失败退避；按上海日期分桶，跨天后当天失败的步骤重新获得重试额度。 */
const opsRetry = new Map<string, { failures: number; nextAt: number; date: string }>()

/** 每日备份/月度演练按日期或月份幂等入队；失败任务 10 分钟后再试，当天最多 3 次。 */
async function queueOpsRhythm(steps: OpsDueStep[], at: Date): Promise<void> {
  if (!steps.length) return
  const db = await getDb()
  const today = shanghaiClock(at).date
  for (const step of steps) {
    const existing = await db.execute({
      sql: 'SELECT status FROM tasks WHERE idempotency_key = ? LIMIT 1',
      args: [step.key],
    })
    const status = existing.rows.length ? String(existing.rows[0].status) : ''
    if (status === 'succeeded' || status === 'queued' || status === 'running') continue
    if (status === 'failed' || status === 'canceled') {
      const state = opsRetry.get(step.key)
      const sameDay = state?.date === today
      const failures = sameDay ? state.failures : 0
      if (failures >= OPS_MAX_RETRIES) continue
      if (sameDay && at.getTime() < state.nextAt) continue
      opsRetry.set(step.key, { failures: failures + 1, nextAt: at.getTime() + OPS_RETRY_MS, date: today })
    }
    const task = await enqueueTask({
      type: step.type,
      params: {},
      idempotencyKey: step.key,
    })
    if (task.status === 'queued' || task.status === 'running') scheduleTaskDrain()
  }
}

type ReportKind =
  | 'quote'
  | 'overseas'
  | 'margin'
  | 'daily'
  | 'paper'
  | 'news'
  | 'calendar'
  | 'heartbeat'
  | 'ops'
  | 'deadman'
  | 'tick'
const REPORT_LABEL: Record<ReportKind, string> = {
  quote: 'A 股快照失败',
  overseas: '外盘快照失败',
  margin: '两融数据更新失败',
  daily: '收盘分析入队失败',
  paper: '模拟盘任务入队失败',
  news: '新闻管线入队失败',
  calendar: '交易日历检查失败',
  heartbeat: '调度器心跳写入失败',
  ops: '运维任务入队失败',
  deadman: 'dead-man 结算检查失败',
  tick: '调度器异常',
}

export interface LiveSchedulerDeps {
  now?: () => Date
  dbReady?: () => boolean | Promise<boolean>
  isTradingDay?: (date: string) => Promise<boolean>
  refreshQuotes?: () => Promise<unknown>
  refreshOverseas?: () => Promise<unknown>
  refreshMargin?: (today: string) => Promise<{ updated: boolean; tradeDate: string }>
  queueClose?: (tradeDate: string) => Promise<unknown>
  closeTasksFailed?: (tradeDate: string) => Promise<boolean>
  queuePaper?: (steps: PaperDueStep[], at: Date) => Promise<unknown>
  queueNews?: (at: Date) => Promise<unknown>
  recordHeartbeat?: (at: Date) => Promise<unknown>
  queueOps?: (steps: OpsDueStep[], at: Date) => Promise<unknown>
  checkSettleDeadman?: (date: string, at: Date) => Promise<unknown>
  /** 是否由本进程跑新闻管线；桌面端交给 Electron，避免双跑。 */
  newsAutomation?: boolean
  log?: (message: string) => void
}

export interface LiveScheduler {
  tick: () => Promise<void>
  start: () => void
  stop: () => void
}

export function createLiveScheduler(overrides: LiveSchedulerDeps = {}): LiveScheduler {
  const now = overrides.now || (() => new Date())
  const dbReady = overrides.dbReady || localDbReady
  // 抓取函数自己吞掉单源失败并返回 warnings；一条都没写才算整轮失败，交给日志去重。
  const refreshQuotes = overrides.refreshQuotes || (async () => {
    const result = await refreshLiveQuotes()
    if (result.written === 0) throw new Error(result.warnings.join('；') || '没有可用的行情源')
    return result
  })
  const refreshOverseas = overrides.refreshOverseas || (async () => {
    const result = await refreshOverseasQuotes()
    if (result.written === 0) throw new Error(result.warnings.join('；') || '外盘行情为空')
    return result
  })
  const refreshMargin = overrides.refreshMargin || ((today: string) => ingestMarginIfPublished(today))
  const newsAutomation = overrides.newsAutomation ?? process.env.DESKTOP_MODE !== '1'
  const queueClose = overrides.queueClose || queueDailyCloseAnalysis
  const closeFailed = overrides.closeTasksFailed || closeTasksFailed
  const queuePaper = overrides.queuePaper || queuePaperRhythm
  const queueNews = overrides.queueNews || ((at: Date) => enqueueNewsPipeline(at))
  const recordHeartbeat = overrides.recordHeartbeat || ((at: Date) => writeSchedulerHeartbeat(at))
  const queueOps = overrides.queueOps || queueOpsRhythm
  const checkSettleDeadman = overrides.checkSettleDeadman || ((_date: string, at: Date) => checkPaperSettleDeadman(at))
  const tradingDayAt = overrides.isTradingDay
    || ((date: string) => isChinaMarketOpen(date, { allowNetwork: true }))
  const log = overrides.log || ((message: string) => console.log(`[live] ${message}`))

  const lastErrors: Record<string, string> = {}
  let lastHeartbeatAt = 0
  let deadmanDoneDate = ''
  let lastQuoteAt = 0
  let lastOverseasAt = 0
  let lastNewsAt = 0
  let lastMarginAt = 0
  let marginDoneDate = ''
  let dailyDoneDate = ''
  let dailyAttemptAt = 0
  let dailyRetryMs = DAILY_RETRY_BASE_MS
  let calendarDate = ''
  let calendarOpen = true
  let ticking = false
  let timer: ReturnType<typeof setInterval> | null = null
  let kick: ReturnType<typeof setTimeout> | null = null

  function report(kind: ReportKind, err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    if (lastErrors[kind] === message) return
    lastErrors[kind] = message
    log(`${REPORT_LABEL[kind]}：${message}`)
  }

  /** 每个交易日只查一次；失败不缓存，下一轮重试。 */
  async function tradingDayOf(date: string): Promise<boolean> {
    if (date === calendarDate) return calendarOpen
    try {
      calendarOpen = await tradingDayAt(date)
      calendarDate = date
      delete lastErrors.calendar
      return calendarOpen
    } catch (err) {
      report('calendar', err)
      return false
    }
  }

  async function tick(): Promise<void> {
    if (ticking) return
    ticking = true
    try {
      if (!(await dbReady())) return
      const at = now()
      const stamp = at.getTime()
      const plan = livePlan(at)
      const clock = shanghaiClock(at)

      // 心跳先写：不依赖交易日历（它可能走网络），停摆判定只看这一条。
      if (stamp - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
        lastHeartbeatAt = stamp
        try {
          await recordHeartbeat(at)
          delete lastErrors.heartbeat
        } catch (err) {
          report('heartbeat', err)
        }
      }

      // 节假日与调休补班日不跑行情、收盘与模拟盘；外盘仍按自身时段刷新。
      const tradingDay = await tradingDayOf(clock.date)

      // 新闻是 7×24 的；本地 Web 用 30 分钟幂等桶，避免重启/多进程重复调用 LLM。
      if (newsAutomation && stamp - lastNewsAt >= NEWS_INTERVAL_MS) {
        lastNewsAt = stamp
        try {
          await queueNews(at)
          delete lastErrors.news
        } catch (err) {
          report('news', err)
        }
      }

      if (tradingDay && plan.quoteIntervalMs != null && stamp - lastQuoteAt >= plan.quoteIntervalMs) {
        lastQuoteAt = stamp
        try {
          await refreshQuotes()
          delete lastErrors.quote
        } catch (err) {
          report('quote', err)
        }
      }

      if (stamp - lastOverseasAt >= plan.overseasIntervalMs) {
        lastOverseasAt = stamp
        try {
          await refreshOverseas()
          delete lastErrors.overseas
        } catch (err) {
          report('overseas', err)
        }
      }

      // 两融是 T-1：只在开市前抓，未到披露时点就 5 分钟后再试，09:30 后交给收盘任务兜底。
      if (
        tradingDay
        && clock.minutes >= MARGIN_START_MINUTES
        && clock.minutes < MARGIN_END_MINUTES
        && marginDoneDate !== clock.date
        && stamp - lastMarginAt >= MARGIN_RETRY_MS
      ) {
        lastMarginAt = stamp
        try {
          const result = await refreshMargin(clock.date)
          if (result.updated) {
            marginDoneDate = clock.date
            delete lastErrors.margin
            log(`两融数据已更新至 ${result.tradeDate}`)
          } else {
            report('margin', new Error(`两融数据尚未更新（最新 ${result.tradeDate}）`))
          }
        } catch (err) {
          report('margin', err)
        }
      }

      if (tradingDay && shouldQueueDailyClose(at)) {
        const tradeDate = shanghaiClock(at).date
        const firstOfDay = dailyDoneDate !== tradeDate
        if (firstOfDay) dailyRetryMs = DAILY_RETRY_BASE_MS
        let retryAfterFailure = false
        let checked = false
        if (!firstOfDay && stamp - dailyAttemptAt >= dailyRetryMs) {
          checked = true
          // 查询失败不能中断本轮 tick（否则后面的模拟盘步骤也被跳过），下一轮再看。
          try {
            retryAfterFailure = await closeFailed(tradeDate)
          } catch (err) {
            report('daily', err)
          }
        }
        // 上游（东财）整段不可用时，任务会连续失败；逐次翻倍退避，
        // 避免每 5 分钟把同一轮失败写进任务中心。
        if (checked && !retryAfterFailure) dailyRetryMs = DAILY_RETRY_BASE_MS
        const due = firstOfDay
          ? stamp - dailyAttemptAt >= dailyRetryMs
          : retryAfterFailure
        if (due) {
          dailyAttemptAt = stamp
          if (retryAfterFailure) {
            dailyRetryMs = Math.min(dailyRetryMs * 2, DAILY_RETRY_MAX_MS)
          }
          try {
            await queueClose(tradeDate)
            delete lastErrors.daily
            dailyDoneDate = tradeDate
            log(`${tradeDate} 收盘行情与分析已排队`)
          } catch (err) {
            report('daily', err)
          }
        }
      }

      // 周复盘是研究动作而非行情处理，周六休市也照常跑；其余步骤只在开市日入队。
      const paperSteps = paperStepsDue(at)
        .filter((step) => tradingDay || step.type === 'paper_review_weekly')
      if (paperSteps.length) {
        try {
          await queuePaper(paperSteps, at)
          delete lastErrors.paper
        } catch (err) {
          report('paper', err)
        }
      }

      // 备份与演练是运维动作，休市日也照常入队；错过当天可在之后任意一天补跑。
      const opsSteps = opsStepsDue(at)
      if (opsSteps.length) {
        try {
          await queueOps(opsSteps, at)
          delete lastErrors.ops
        } catch (err) {
          report('ops', err)
        }
      }

      // dead-man：16:40 后结算任务还没成功就写紧急通知，每日只查一次。
      if (tradingDay && clock.minutes >= SETTLE_DEADLINE_MINUTES && deadmanDoneDate !== clock.date) {
        try {
          await checkSettleDeadman(clock.date, at)
          deadmanDoneDate = clock.date
          delete lastErrors.deadman
        } catch (err) {
          report('deadman', err)
        }
      }
    } catch (err) {
      report('tick', err)
    } finally {
      ticking = false
    }
  }

  function unref(handle: unknown): void {
    (handle as { unref?: () => void }).unref?.()
  }

  function start(): void {
    if (timer) return
    kick = setTimeout(() => { void tick() }, START_DELAY_MS)
    unref(kick)
    timer = setInterval(() => { void tick() }, TICK_MS)
    unref(timer)
  }

  function stop(): void {
    if (kick) clearTimeout(kick)
    if (timer) clearInterval(timer)
    kick = null
    timer = null
  }

  return { tick, start, stop }
}

export function startLiveScheduler(): boolean {
  if (!liveSchedulerEnabled()) return false
  const holder = globalThis as Record<string, unknown>
  if (holder[SINGLETON_KEY]) return false
  const scheduler = createLiveScheduler()
  holder[SINGLETON_KEY] = scheduler
  scheduler.start()
  console.log('[live] 交易时段抓取已启动')
  return true
}
