import { useCallback, useEffect, useRef, useState } from 'react'
import Head from 'next/head'
import type { GetServerSideProps } from 'next'
import { useRouter } from 'next/router'
import { CloudSun, Gauge, Loader2, Radar, RefreshCw, ShieldAlert, Timer, TrendingUp } from 'lucide-react'
import AppShell from '@/components/app-shell'
import { TodayTabs } from '@/components/TodayTabs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { InvestigationSheet, type InvestigationTarget } from '@/components/desk/investigation-sheet'
import { JudgmentSheet } from '@/components/desk/judgment-sheet'
import { SideRail } from '@/components/desk/side-rail'
import { deskApi } from '@/components/desk/api'
import { AlertRow, ConfidenceBadge, DeskPanel, EmptyHint, JudgmentRow, StanceBadge, confidenceText, stanceText } from '@/components/desk/ui'
import { useDesktopRefresh } from '@/components/cockpit/desktop-refresh'
import { ensureCockpitDemoSeed } from '@/lib/cockpit/demo'
import { formatPrice, formatQuoteAge, formatSignedPct, formatTime, formatTimeWithDate } from '@/lib/cockpit/format'
import { serializable } from '@/lib/cockpit/page-data'
import { quoteAgeSeconds, quoteFetchedRecently } from '@/lib/cockpit/quote-age'
import { isOverseasQuoteFresh } from '@/lib/desk/overseas-freshness'
import { emptyDeskSnapshot, getDeskSnapshot, getDeskStatus } from '@/lib/desk/repo'
import type { DeskSnapshot, DeskStatus, JudgmentView, OverseasQuoteView, RealtimeQuoteView } from '@/lib/desk/types'
import { CONTENT_GUTTER } from '@/lib/layout-classes'
import { sanitizeErrorMessage } from '@/lib/safe-json'

interface DeskPageProps {
  snapshot: DeskSnapshot
  status: DeskStatus
  loadError?: string
}

export const getServerSideProps: GetServerSideProps<DeskPageProps> = async () => {
  try {
    if (process.env.COCKPIT_DEMO === '1') await ensureCockpitDemoSeed()
    const [snapshot, status] = await Promise.all([getDeskSnapshot(), getDeskStatus()])
    return { props: serializable({ snapshot, status }) }
  } catch (err) {
    console.error('[desk]', err instanceof Error ? err.message : err)
    return {
      props: serializable({
        snapshot: emptyDeskSnapshot(),
        status: emptyStatus(),
        loadError: '投研台数据暂时读不到。请稍后重试，或到任务中心重新生成收盘简报。',
      }),
    }
  }
}

function emptyStatus(): DeskStatus {
  return {
    tradeDate: null,
    hasSnapshot: false,
    stale: true,
    staleSeconds: null,
    openAlerts: 0,
    judgments: 0,
    industries: 0,
    lastComputedAt: null,
    sourceHealth: [],
    isDemo: false,
  }
}

const OVERSEAS_NAME: Record<string, string> = {
  _SPX: '标普500',
  _NDX: '纳斯达克100',
  _DJI: '道琼斯',
}

function freshness(iso?: string | null) {
  if (!iso) return '尚未更新'
  const diff = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  if (diff < 60) return '刚刚更新'
  if (diff < 3600) return `${Math.round(diff / 60)} 分钟前`
  if (diff < 86400) return `${Math.round(diff / 3600)} 小时前`
  return `${Math.round(diff / 86400)} 天前`
}

function changeClass(value?: number | null) {
  if (value == null || value === 0) return 'text-muted-foreground'
  return value > 0 ? 'text-chart-3' : 'text-chart-2'
}

/** 延迟行情独立于当日判断：没有市场判断时也要能看到，且永远标注延迟。 */
function RealtimeQuotes({ quotes }: { quotes: RealtimeQuoteView[] }) {
  if (!quotes.length) return null
  return (
    <section className="overflow-hidden rounded-lg border border-border/60" aria-label="行情快照">
      <div className="flex items-center justify-between bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground">
        <span className="flex items-center gap-1"><Timer className="size-3.5" />行情快照</span>
      </div>
      {quotes.map((quote) => (
        <RealtimeRow key={`${quote.code}:${quote.tradeTime}`} quote={quote} />
      ))}
    </section>
  )
}

function RealtimeRow({ quote }: { quote: RealtimeQuoteView }) {
  const ageSeconds = quoteAgeSeconds(quote.tradeTime)
  const fresh = quoteFetchedRecently(quote.fetchedAt)
  return (
    <div className="relative flex items-center justify-between gap-2 px-4 py-2 text-[13px] after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-border/50 after:content-[''] last:after:hidden">
      <div className="min-w-0">
        <p className="truncate font-medium">{quote.name || quote.code}</p>
        {/* 年龄按行情时间现算：只写抓取时间会把三周前的收盘读成“刚刚更新” */}
        <p className="text-[11px] text-muted-foreground" suppressHydrationWarning>
          {quote.code} · 行情时间 {formatTime(quote.tradeTime)} · {ageSeconds == null ? '行情时间 —' : formatQuoteAge(ageSeconds, fresh)}
        </p>
      </div>
      <div className="shrink-0 text-right tabular-nums">
        <p className="font-medium">{formatPrice(quote.price)}</p>
        <p className={changeClass(quote.changePct)}>
          {quote.changePct == null ? '—' : formatSignedPct(quote.changePct)}
        </p>
      </div>
    </div>
  )
}

function OverseasRow({ quote, mounted }: { quote: OverseasQuoteView; mounted: boolean }) {
  const ageSeconds = quoteAgeSeconds(quote.tradeTime)
  // 与评分同一口径：交易时间或抓取时间任一超窗都算旧行情。
  const stale = !isOverseasQuoteFresh(quote)
  // 服务端与首次客户端渲染都不出标签，挂载后再揭示，避免阈值跨过时的结构 hydration 不一致。
  const showStale = mounted && stale
  return (
    <div className="relative flex items-center justify-between gap-2 px-4 py-2 text-[13px] after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-border/50 after:content-[''] last:after:hidden">
      <div className="min-w-0">
        <p className="truncate font-medium">{OVERSEAS_NAME[quote.symbol] || quote.symbol}</p>
        {/* 相对时间随渲染时刻变化，SSR 与 hydration 必然不同 */}
        <p className="text-[11px] text-muted-foreground" suppressHydrationWarning>
          {quote.delayMinutes ? `源延迟 ${quote.delayMinutes} 分钟 · ` : ''}
          行情时间 {formatTimeWithDate(quote.tradeTime)}
          {ageSeconds == null
            ? ''
            : stale
              ? ` · 行情距今 ${Math.floor(ageSeconds / 86400)} 天`
              : ` · ${formatQuoteAge(ageSeconds, false)}`}
          {showStale && <span className="text-chart-5"> · 旧行情</span>}
        </p>
      </div>
      <div className="shrink-0 text-right tabular-nums">
        <p className="font-medium">{formatPrice(quote.price)}</p>
        <p className={changeClass(quote.changePct)}>
          {quote.changePct == null ? '—' : formatSignedPct(quote.changePct)}
        </p>
      </div>
    </div>
  )
}

export default function DeskPage({ snapshot: initialSnapshot, status: initialStatus, loadError: initialLoadError }: DeskPageProps) {
  const [snapshot, setSnapshot] = useState(initialSnapshot)
  const [status, setStatus] = useState(initialStatus)
  // GSSP 失败后重试成功必须退出失败态，否则页头与空态永远停在“加载失败”。
  const [loadError, setLoadError] = useState(initialLoadError)
  const [mounted, setMounted] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [busyAlert, setBusyAlert] = useState('')
  const [busyAllAlerts, setBusyAllAlerts] = useState(false)
  const [judgmentTarget, setJudgmentTarget] = useState<JudgmentView | null>(null)
  const [investigationTarget, setInvestigationTarget] = useState<InvestigationTarget | null>(null)
  const refreshTimer = useRef<number | null>(null)
  const refreshingRef = useRef(false)
  const openedAlertRef = useRef('')
  const router = useRouter()
  const { isDesktop, tick } = useDesktopRefresh()

  useEffect(() => setMounted(true), [])

  useEffect(() => () => {
    if (refreshTimer.current) window.clearInterval(refreshTimer.current)
  }, [])

  const reload = useCallback(async () => {
    const [nextSnapshot, nextStatus] = await Promise.all([
      deskApi<DeskSnapshot>('/api/desk/snapshot'),
      deskApi<DeskStatus>('/api/desk/status'),
    ])
    setSnapshot(nextSnapshot)
    setStatus(nextStatus)
    setLoadError(undefined)
  }, [])

  // 深挖完成通知带 /desk?alert=<id>，进入页面时直接打开对应预警的调查弹层。
  useEffect(() => {
    const alertId = typeof router.query.alert === 'string' ? router.query.alert : ''
    if (!alertId || openedAlertRef.current === alertId) return
    const alert = snapshot.alerts.find((item) => item.id === alertId)
    if (!alert) return
    openedAlertRef.current = alertId
    setInvestigationTarget({ kind: 'alert', alert })
  }, [router.query.alert, snapshot.alerts])

  // 驾驶舱常驻：Web 每分钟静默对齐；桌面端跟随全局刷新节拍（/desk 不重跑 GSSP）
  useEffect(() => {
    if (isDesktop) return
    const timer = window.setInterval(() => {
      if (refreshingRef.current || document.visibilityState !== 'visible') return
      void reload().catch(() => {})
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [isDesktop, reload])

  // 挂载时记下当前拍：provider 的 tick 跨页面存活，非零的旧值不能触发重复拉取
  const handledTick = useRef(tick)
  useEffect(() => {
    if (!isDesktop) return
    if (tick === handledTick.current) return
    handledTick.current = tick
    if (refreshingRef.current || document.visibilityState !== 'visible') return
    void reload().catch(() => {})
  }, [isDesktop, tick, reload])

  const stopRefreshing = () => {
    if (refreshTimer.current) window.clearInterval(refreshTimer.current)
    refreshTimer.current = null
    refreshingRef.current = false
    setRefreshing(false)
  }

  const refresh = async () => {
    if (refreshingRef.current) return
    refreshingRef.current = true
    setRefreshing(true)
    setError('')
    try {
      const { task } = await deskApi<{ task: { id: string; status: string; error: string | null } }>('/api/desk/refresh', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      if (task.status === 'succeeded') {
        await reload()
        stopRefreshing()
        return
      }
      if (task.status === 'failed' || task.status === 'canceled') {
        await reload().catch(() => {})
        setError(task.error ? sanitizeErrorMessage(task.error) : '刷新任务未能完成，请重试。')
        stopRefreshing()
        return
      }
      const startedAt = Date.now()
      refreshTimer.current = window.setInterval(async () => {
        try {
          // 按任务 id 轮询，失败/取消能立刻反馈，也不依赖 lastComputedAt 是否变化。
          const next = await deskApi<{ status: string; error: string | null }>(`/api/cockpit/tasks?id=${encodeURIComponent(task.id)}`)
          if (next.status === 'succeeded') {
            stopRefreshing()
            await reload()
            return
          }
          if (next.status === 'failed' || next.status === 'canceled') {
            stopRefreshing()
            await reload().catch(() => {})
            setError(next.error ? sanitizeErrorMessage(next.error) : '刷新任务未能完成，请重试。')
            return
          }
          if (Date.now() - startedAt > 120_000) {
            stopRefreshing()
            setError('刷新用时较长，已停止等待；数据可能稍后到达，页面会自动对齐。')
          }
        } catch {
          // 轮询抖动忽略，下一轮继续
        }
      }, 2500)
    } catch (err) {
      setError((err as Error).message)
      stopRefreshing()
    }
  }

  const acknowledge = async (alertId: string) => {
    setBusyAlert(alertId)
    setError('')
    try {
      await deskApi('/api/desk/alerts', { method: 'POST', body: JSON.stringify({ id: alertId }) })
      setSnapshot((prev) => ({
        ...prev,
        alerts: prev.alerts.filter((alert) => alert.id !== alertId),
      }))
      setStatus((prev) => ({ ...prev, openAlerts: Math.max(0, prev.openAlerts - 1) }))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusyAlert('')
    }
  }

  const acknowledgeAll = async () => {
    setBusyAllAlerts(true)
    setError('')
    try {
      const { acknowledged } = await deskApi<{ acknowledged: number }>('/api/desk/alerts', {
        method: 'POST',
        body: JSON.stringify({ all: true }),
      })
      setSnapshot((prev) => ({ ...prev, alerts: [] }))
      setStatus((prev) => ({ ...prev, openAlerts: Math.max(0, prev.openAlerts - acknowledged) }))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusyAllAlerts(false)
    }
  }

  const unhealthy = snapshot.dataQuality.filter((source) => source.status !== 'ok' && source.status !== 'demo')
  const isDemo = snapshot.isDemo || status.isDemo
  const updatedAt = loadError ? null : snapshot.market?.computedAt || snapshot.asOf || null
  const industryCount = snapshot.industries.length >= 80
    ? '前 80 个行业'
    : `${snapshot.industries.length} 个行业`

  return (
    <>
      <Head>
        <title>投研台 · 财经信号</title>
        <meta name="description" content="市场判断、行业台账、风险预警与深挖结论，一屏完成盘前决策" />
      </Head>
      <AppShell
        title="投研台"
        scrollable={false}
        actions={(
          <Button size="sm" variant="outline" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            {refreshing ? '刷新中' : '刷新数据'}
          </Button>
        )}
      >
        <div className="flex min-h-0 flex-1 flex-col">
          <div className={`shrink-0 ${CONTENT_GUTTER}`}>
            <header className="flex flex-wrap items-start justify-between gap-3 pb-4 pt-6">
              <div className="min-w-0">
                <h1 className="sr-only">投研台</h1>
                <p className="max-w-2xl text-[13px] leading-5 text-muted-foreground">
                  市场判断、行业台账与风险预警
                </p>
              </div>
              <TodayTabs />
            </header>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-card px-4 py-2 text-[13px] text-muted-foreground ring-1 ring-foreground/10">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <Radar className="size-3.5" />
                交易日 {snapshot.tradeDate || status.tradeDate || '—'}
              </span>
              {updatedAt && <span suppressHydrationWarning>数据更新 {freshness(updatedAt)}</span>}
              {isDemo && <Badge variant="outline" className="h-5 px-1.5 text-[11px]">示例数据</Badge>}
              {unhealthy.length > 0 && (
                <span className="flex items-center gap-1 text-chart-5">
                  <ShieldAlert className="size-3.5" />{unhealthy.length} 个数据源异常
                </span>
              )}
              <span className="ml-auto hidden text-xs lg:inline">仅供个人研究参考，不构成投资建议</span>
            </div>
          </div>

          {error && (
            <div className={`shrink-0 pt-2 ${CONTENT_GUTTER}`}>
              <div className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2 text-[13px] text-destructive" role="alert">{error}</div>
            </div>
          )}

          {!snapshot.tradeDate ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <Gauge className="size-8 text-muted-foreground" />
              <div>
                <p className="text-[15px] font-medium">{loadError ? '投研台数据加载失败' : '还没有投研快照'}</p>
                <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                  {loadError || '点击下方按钮拉取行情与公告，生成最近交易日的市场与行业判断。'}
                </p>
              </div>
              <Button
                size="sm"
                disabled={refreshing}
                onClick={() => {
                  if (loadError) {
                    void reload().catch((err: Error) => setError(err.message))
                    return
                  }
                  void refresh()
                }}
              >
                {refreshing ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
                {loadError ? '重试加载' : '生成最新快照'}
              </Button>
              {snapshot.realtime.length > 0 && (
                <div className="mt-2 w-full max-w-md">
                  <RealtimeQuotes quotes={snapshot.realtime} />
                </div>
              )}
            </div>
          ) : (
            <div className={`grid min-h-0 flex-1 auto-rows-max grid-cols-1 gap-3 overflow-y-auto py-3 md:grid-cols-2 lg:py-4 xl:auto-rows-fr xl:grid-cols-4 xl:overflow-hidden ${CONTENT_GUTTER}`}>
              <DeskPanel
                icon={<Gauge />}
                title="市场脉搏"
                meta={snapshot.market ? `${stanceText(snapshot.market.stance)} · ${confidenceText(snapshot.market.confidence)}` : undefined}
                className="xl:h-full"
                contentClassName="flex flex-col"
              >
                {snapshot.market ? (
                  <div className="flex min-h-0 flex-col xl:flex-1">
                    <button
                      type="button"
                      onClick={() => setJudgmentTarget(snapshot.market)}
                      className="w-full px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/60 focus-visible:outline-none"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <StanceBadge stance={snapshot.market.stance} />
                        <ConfidenceBadge confidence={snapshot.market.confidence} />
                        <span className="text-[13px] tabular-nums text-muted-foreground">评分 {snapshot.market.score.toFixed(1)}</span>
                      </div>
                      <p className="mt-2 text-[15px] font-semibold leading-6 tracking-tight">{snapshot.market.headline}</p>
                      <p className="mt-1 line-clamp-3 text-[13px] leading-5 text-muted-foreground">{snapshot.market.summary}</p>
                      {snapshot.market.drivers.length > 0 && (
                        <ul className="mt-2 space-y-0.5">
                          {snapshot.market.drivers.slice(0, 2).map((driver) => (
                            <li key={driver} className="flex gap-1.5 text-xs leading-4 text-muted-foreground">
                              <TrendingUp className="mt-0.5 size-3 shrink-0 text-chart-3" />
                              <span className="line-clamp-1">{driver}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </button>
                    <div className="space-y-2 p-2 xl:min-h-0 xl:flex-1 xl:overflow-y-auto">
                      <section className="overflow-hidden rounded-lg border border-border/60" aria-label="外盘隔夜行情">
                        <div className="flex items-center justify-between bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground">
                          <span className="flex items-center gap-1"><CloudSun className="size-3.5" />外盘隔夜</span>
                          <span>按标的标注行情时间</span>
                        </div>
                        {snapshot.overseas.length
                          ? snapshot.overseas.map((quote) => <OverseasRow key={quote.symbol} quote={quote} mounted={mounted} />)
                          : <EmptyHint>暂无外盘行情</EmptyHint>}
                      </section>
                      <RealtimeQuotes quotes={snapshot.realtime} />
                    </div>
                  </div>
                ) : (
                  <div className="flex min-h-0 flex-col xl:flex-1">
                    <EmptyHint>还没有生成市场判断，点右上角“刷新数据”拉取行情与公告。</EmptyHint>
                    <div className="p-2">
                      <RealtimeQuotes quotes={snapshot.realtime} />
                    </div>
                  </div>
                )}
              </DeskPanel>

              <DeskPanel
                icon={<TrendingUp />}
                title="行业判断"
                meta={industryCount}
                className="xl:h-full"
              >
                {snapshot.industries.length
                  ? snapshot.industries.map((judgment) => (
                    <JudgmentRow key={judgment.id} judgment={judgment} onSelect={() => setJudgmentTarget(judgment)} />
                  ))
                  : <EmptyHint>没有行业判断。数据补齐后刷新即可生成。</EmptyHint>}
              </DeskPanel>

              <DeskPanel
                icon={<ShieldAlert />}
                title="风险预警"
                meta={`${status.openAlerts} 条未处理`}
                className="xl:h-full"
                action={snapshot.alerts.length > 0 ? (
                  <button
                    type="button"
                    disabled={busyAllAlerts}
                    onClick={() => void acknowledgeAll()}
                    className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                  >
                    {busyAllAlerts && <Loader2 className="size-3 animate-spin" />}
                    全部已读
                  </button>
                ) : null}
              >
                {snapshot.alerts.length
                  ? snapshot.alerts.map((alert) => (
                    <AlertRow
                      key={alert.id}
                      alert={alert}
                      busy={busyAlert === alert.id}
                      onDeepDive={() => setInvestigationTarget({ kind: 'alert', alert })}
                      onAcknowledge={() => void acknowledge(alert.id)}
                    />
                  ))
                  : <EmptyHint>没有未处理的预警。新的政策、公告或异动会出现在这里。</EmptyHint>}
              </DeskPanel>

              <SideRail onChanged={() => void reload()} />
            </div>
          )}
        </div>
      </AppShell>

      <JudgmentSheet
        judgment={judgmentTarget}
        onClose={() => setJudgmentTarget(null)}
        onDeepDive={(judgment) => {
          setJudgmentTarget(null)
          setInvestigationTarget({ kind: 'judgment', judgment })
        }}
      />
      <InvestigationSheet
        target={investigationTarget}
        onClose={() => setInvestigationTarget(null)}
        onChanged={() => void reload()}
      />
    </>
  )
}
