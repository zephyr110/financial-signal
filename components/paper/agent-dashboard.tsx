import { useCallback, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { Bot, RefreshCw, Sparkles } from 'lucide-react'
import { Disclosure, EmptyState, SectionHeader, Sparkline } from '@/components/cockpit/bits'
import { Button, buttonVariants } from '@/components/ui/button'
import { Hint } from '@/components/ui/hint'
import { formatBpPct, formatCny, formatShortDate, formatSignedCny, formatTime } from '@/lib/cockpit/format'
import type {
  AgentDashboard,
  AgentDecisionView,
  AgentHorizonAccuracy,
  AgentRunDetail,
} from '@/lib/paper/agent-stats'
import { cn } from '@/lib/utils'
import { AGENT_EVENT_KIND, AGENT_RUN_STATUS, ORDER_STATUS, agentAttemptFailureLabel, agentDecisionStatusLabel, agentFailureLabel, positiveTone, reasonLabel } from './labels'
import { Tag, runStatusTone } from './ui'

type Horizon = 1 | 5 | 20
type View = 'runs' | 'decisions'
type RunFilter = 'all' | 'executed' | 'failed'

const HORIZONS: Horizon[] = [1, 5, 20]

function pct(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(1)}%`
}

/** 页内分段控件：评估周期与查看方式同款，筛选器用 pill 变体。 */
function Segmented<T extends string | number>({
  label,
  options,
  value,
  onChange,
  variant = 'solid',
  children,
}: {
  label: string
  options: ReadonlyArray<readonly [T, string]>
  value: T
  onChange: (next: T) => void
  variant?: 'solid' | 'pill'
  children?: ReactNode
}) {
  return (
    <div
      className={variant === 'solid'
        ? 'inline-flex items-center gap-0.5 rounded-control border bg-muted/40 p-0.5'
        : 'flex flex-wrap items-center gap-1.5'}
      role="group"
      aria-label={label}
    >
      {options.map(([key, text]) => (
        <button
          key={key}
          type="button"
          aria-pressed={value === key}
          onClick={() => onChange(key)}
          className={variant === 'solid'
            ? cn(
              'inline-flex min-h-7 items-center rounded-item px-2.5 text-xs font-medium',
              value === key ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
            )
            : cn(
              'inline-flex min-h-7 items-center rounded-full border px-2.5 text-micro font-medium',
              value === key ? 'border-primary/30 bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground',
            )}
        >
          {text}
        </button>
      ))}
      {children}
    </div>
  )
}

function HeroStat({
  label,
  value,
  note,
  tone,
}: {
  label: string
  value: string
  note: string
  tone?: string
}) {
  return (
    <div className="bg-card p-3">
      <span className="block text-caption text-muted-foreground">{label}</span>
      <b className={cn('mt-0.5 block text-heading font-semibold tabular-nums', tone)}>{value}</b>
      <span className="block text-caption leading-4 text-muted-foreground">{note}</span>
    </div>
  )
}

function AccuracyTable({ stats, horizon }: { stats: AgentHorizonAccuracy; horizon: Horizon }) {
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <div className="ck-card ck-card-pad">
        <h3 className="ck-section-title">按动作</h3>
        <p className="ck-section-detail">同一动作在不同方向下的命中率；已评估样本不足 5 条时只显示计数，不显示百分比。空仓的 hold 不计方向样本；avoid 按看空、持仓的 hold 按看多计入。</p>
        <div className="mt-2 grid gap-1.5">
          {stats.byAction.length === 0 && <p className="text-caption text-muted-foreground">还没有 T+{horizon} 结果。</p>}
          {stats.byAction.map((bucket) => (
            <div className="flex items-center justify-between gap-3 rounded-item border px-2.5 py-1.5 text-caption" key={bucket.key}>
              <span className="font-medium">{bucket.label}</span>
              <span className="text-muted-foreground">
                {bucket.evaluated} 条 · 方向 {pct(bucket.directionHitRate)} · alpha {pct(bucket.alphaHitRate)}
              </span>
              <span className={cn('tabular-nums', positiveTone(bucket.avgAlphaBp))}>
                {formatBpPct(bucket.avgAlphaBp)}
              </span>
            </div>
          ))}
        </div>
      </div>
      <div className="ck-card ck-card-pad">
        <h3 className="ck-section-title">置信度校准</h3>
        <p className="ck-section-detail">高置信决策是否真的更准；偏差会直接暴露模型过度自信。</p>
        <div className="mt-2 grid gap-2">
          {stats.byConviction.length === 0 && <p className="text-caption text-muted-foreground">还没有可校准的样本。</p>}
          {stats.byConviction.map((bucket) => (
            <div className="grid gap-1" key={bucket.key}>
              <div className="flex items-center justify-between text-caption">
                <span className="font-medium">{bucket.key}</span>
                <span className="text-muted-foreground">{bucket.evaluated} 条</span>
                <span className={cn('tabular-nums', positiveTone(bucket.avgAlphaBp))}>{formatBpPct(bucket.avgAlphaBp)}</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="presentation">
                <div
                  className="h-full rounded-full bg-primary"
                  style={{ width: `${Math.max(0, Math.min(100, bucket.directionHitRate ?? 0))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function OutcomeChips({
  decision,
  activeHorizon,
}: {
  decision: AgentDecisionView
  activeHorizon?: Horizon
}) {
  if (!decision.outcomes.length) {
    return <span className="text-caption text-muted-foreground">结果待评估</span>
  }
  return (
    <span className="flex flex-wrap gap-1.5">
      {decision.outcomes.map((outcome) => (
        <Hint
          key={outcome.horizonDays}
          content={outcome.evaluateDate ? `评估日 ${outcome.evaluateDate}` : undefined}
        >
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro tabular-nums',
              outcome.alphaHit == null
                ? 'border-border bg-muted/60 text-muted-foreground'
                : outcome.alphaHit
                  ? 'border-positive/30 bg-positive/10 text-positive'
                  : 'border-destructive/30 bg-destructive/10 text-destructive',
              outcome.horizonDays === activeHorizon && 'ring-1 ring-primary/40',
            )}
          >
            T+{outcome.horizonDays}
            <b className="font-semibold">{formatBpPct(outcome.returnBp)}</b>
            <span className="opacity-75">α {formatBpPct(outcome.alphaBp)}</span>
          </span>
        </Hint>
      ))}
    </span>
  )
}

function DecisionRow({ decision, horizon }: { decision: AgentDecisionView; horizon: Horizon }) {
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <b className="text-body-sm font-semibold">{decision.symbolName}</b>
            <span className="text-caption text-muted-foreground">{decision.symbolCode}</span>
            <Tag tone="accent">{decision.actionLabel}</Tag>
            <span className="text-caption text-muted-foreground">置信 {decision.conviction}</span>
            <span className="text-caption text-muted-foreground">· {formatShortDate(decision.decidedForDate)}</span>
            <span className="text-caption text-chart-5">
              {agentDecisionStatusLabel(decision.status, decision.orderStatus === 'filled')}
              {decision.statusReason ? `（${reasonLabel(decision.statusReason)}）` : ''}
            </span>
          </div>
          <p className="mt-1 text-body-sm leading-5 text-muted-foreground">{decision.thesis}</p>
        </div>
        <OutcomeChips decision={decision} activeHorizon={horizon} />
      </div>
      <Disclosure
        className="ck-disclosure--compact mt-3"
        title="证据与证伪"
        hint={`${decision.evidence.length} 条证据 · ${decision.counterEvidence.length} 条反证`}
        headingLevel={3}
      >
        <div className="grid gap-2 text-body-sm leading-5">
          {decision.plannedQty != null && (
            <p>
              计划 {decision.plannedQty} 股
              {decision.plannedPriceCents != null && ` @≤${(decision.plannedPriceCents / 100).toFixed(2)} 元`}
              {decision.stopPriceCents != null && ` · 止损 ${(decision.stopPriceCents / 100).toFixed(2)} 元`}
              {decision.orderStatus && ` · 委托 ${ORDER_STATUS[decision.orderStatus] ?? decision.orderStatus}`}
            </p>
          )}
          <p><b className="font-medium">证据</b></p>
          <ul className="list-disc pl-4">
            {decision.evidence.map((item, index) => <li key={index}>{item}</li>)}
          </ul>
          <p><b className="font-medium">反证</b></p>
          <ul className="list-disc pl-4">
            {decision.counterEvidence.length
              ? decision.counterEvidence.map((item, index) => <li key={index}>{item}</li>)
              : <li>模型未给出反证</li>}
          </ul>
          <p><b className="font-medium">证伪条件</b>：{decision.invalidation || '未给出'}</p>
        </div>
      </Disclosure>
    </li>
  )
}

function RunDetailPanel({
  detail,
  loading,
  error,
  horizon,
}: {
  detail: AgentRunDetail | null
  loading: boolean
  error: string | null
  horizon: Horizon
}) {
  if (loading) return <div className="ck-card ck-card-pad text-xs text-muted-foreground">正在读取审计记录…</div>
  if (error) return <div className="ck-error-banner">{error}</div>
  if (!detail) return null
  return (
    <div className="ck-card ck-card-pad grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="ck-section-title">
            {detail.run.runKind === 'intraday'
              ? `${formatShortDate(detail.run.planTradeDate)} ${detail.run.slot} 盘中交易`
              : `${formatShortDate(detail.run.barsDate)} 收盘 → 计划 ${formatShortDate(detail.run.planTradeDate)}`}
          </h3>
          <p className="ck-section-detail">模型 {detail.run.model ?? '—'}</p>
        </div>
        <Tag tone={runStatusTone(detail.run.status)}>
          {AGENT_RUN_STATUS[detail.run.status] ?? detail.run.status}
        </Tag>
      </div>
      {(detail.run.errorCode || detail.run.errorMessage) && (
        <div className="ck-error-banner">{agentFailureLabel(detail.run.errorCode)}</div>
      )}
      {detail.run.marketView && (
        <div className="text-body-sm leading-5"><b className="font-medium">市场判断</b>：{detail.run.marketView}</div>
      )}
      {detail.run.review && (
        <div className="text-body-sm leading-5"><b className="font-medium">复盘</b>：{detail.run.review}</div>
      )}

      <div className="grid gap-3 lg:grid-cols-2">
        <div>
          <h4 className="text-caption font-semibold">决策</h4>
          <ul className="mt-1 divide-y rounded-item border">
            {detail.decisions.map((decision) => (
              <li className="px-2.5 py-2 text-caption" key={decision.id}>
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span>{decision.symbolName} · {decision.actionLabel} · 置信 {decision.conviction}</span>
                  <span className="text-muted-foreground">
                    {agentDecisionStatusLabel(decision.status, decision.orderStatus === 'filled')}
                  </span>
                </div>
                <OutcomeChips decision={decision} activeHorizon={horizon} />
              </li>
            ))}
            {detail.decisions.length === 0 && <li className="px-2.5 py-2 text-xs text-muted-foreground">没有决策记录</li>}
          </ul>
        </div>
        <div>
          <h4 className="text-caption font-semibold">委托与成交</h4>
          <ul className="mt-1 divide-y rounded-item border">
            {detail.orders.map((order) => (
              <li className="px-2.5 py-2 text-caption" key={order.id}>
                {order.symbolCode} · {order.side === 'buy' ? '买入' : '卖出'} {order.qty} 股 · {ORDER_STATUS[order.status] ?? order.status}
                {order.fillPriceCents != null && ` · 成交 ${(order.fillPriceCents / 100).toFixed(2)} 元 @${order.fillTradeDate}`}
                {order.rejectCode && ` · ${order.rejectCode}`}
              </li>
            ))}
            {detail.orders.length === 0 && <li className="px-2.5 py-2 text-xs text-muted-foreground">没有委托</li>}
          </ul>
        </div>
      </div>

      <Disclosure
        title="运行日志"
        hint={`${detail.events.length} 条事件 · ${detail.attempts.length} 次模型尝试`}
        headingLevel={3}
      >
        <div className="grid gap-3">
          <div>
            <h4 className="text-caption font-semibold">事件</h4>
            <ul className="mt-1 max-h-56 divide-y overflow-auto rounded-item border">
              {detail.events.map((event) => (
                <li className="px-2.5 py-1.5 text-caption" key={event.id}>
                  <span className="text-muted-foreground">{formatTime(event.createdAt)}</span>
                  <span className="mx-1.5">·</span>
                  <span className="font-medium">{AGENT_EVENT_KIND[event.kind] ?? event.kind}</span>
                  <span className="mx-1.5">·</span>
                  {event.kind === 'attempt_failed' ? agentAttemptFailureLabel(event.message) : event.message}
                </li>
              ))}
              {detail.events.length === 0 && <li className="px-2.5 py-2 text-xs text-muted-foreground">没有事件</li>}
            </ul>
          </div>
          <div>
            <h4 className="text-caption font-semibold">模型尝试</h4>
            <ul className="mt-1 divide-y rounded-item border">
              {detail.attempts.map((attempt) => (
                <li className="px-2.5 py-2 text-caption" key={attempt.attemptNo}>
                  第 {attempt.attemptNo} 次 · {attempt.errorMessage ? `失败：${agentAttemptFailureLabel(attempt.errorMessage)}` : '通过校验'}
                  <span className="block text-muted-foreground">{formatTime(attempt.createdAt)}</span>
                </li>
              ))}
              {detail.attempts.length === 0 && <li className="px-2.5 py-2 text-xs text-muted-foreground">没有尝试记录</li>}
            </ul>
          </div>
        </div>
      </Disclosure>

      <Disclosure title="原始数据" hint="行情 / 新闻 / 账户快照与模型输出" headingLevel={3}>
        <div className="grid gap-2">
          <p className="text-micro font-medium text-muted-foreground">原始输入（行情/新闻/账户快照）</p>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-item border bg-muted/30 p-2 text-micro leading-4">
            {detail.run.inputJson}
          </pre>
          <p className="text-micro font-medium text-muted-foreground">原始模型输出</p>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-item border bg-muted/30 p-2 text-micro leading-4">
            {detail.run.rawResponse ?? '（无输出）'}
          </pre>
        </div>
      </Disclosure>
    </div>
  )
}

export function AgentDashboardView({ dashboard }: { dashboard: AgentDashboard }) {
  const router = useRouter()
  const [horizon, setHorizon] = useState<Horizon>(5)
  const [view, setView] = useState<View>('runs')
  const [runFilter, setRunFilter] = useState<RunFilter>('all')
  const [queued, setQueued] = useState<string | null>(null)
  const [triggerError, setTriggerError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detail, setDetail] = useState<AgentRunDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const detailRequestRef = useRef(0)
  const detailAbortRef = useRef<AbortController | null>(null)

  const stats = dashboard.stats.find((item) => item.horizonDays === horizon) ?? dashboard.stats[0]
  const filteredRuns = dashboard.runs.filter((run) => {
    if (runFilter === 'executed') return run.executed > 0
    if (runFilter === 'failed') return run.status === 'failed'
    return true
  })

  const refresh = useCallback(async () => {
    await router.replace(router.asPath)
  }, [router])

  const trigger = useCallback(async (action: 'plan' | 'outcomes') => {
    setBusy(true)
    setQueued(null)
    setTriggerError(null)
    try {
      const response = await fetch('/api/paper/agent/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload?.error?.message ?? '触发失败')
      setQueued(`${action === 'plan' ? '计划生成' : '到期评估'}已入队，完成后刷新查看。`)
    } catch (err) {
      setTriggerError(err instanceof Error ? err.message : '触发失败')
    } finally {
      setBusy(false)
    }
  }, [])

  const openRun = useCallback(async (runId: string) => {
    detailAbortRef.current?.abort()
    const request = detailRequestRef.current + 1
    detailRequestRef.current = request
    if (detailId === runId) {
      setDetailId(null)
      setDetail(null)
      setDetailError(null)
      setDetailLoading(false)
      return
    }
    const controller = new AbortController()
    detailAbortRef.current = controller
    setDetailId(runId)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    try {
      const response = await fetch(`/api/paper/agent/runs/${encodeURIComponent(runId)}`, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload?.error?.message ?? '读取失败')
      // 慢响应返回时用户可能已切到别的 run，旧数据不能覆盖新选择。
      if (request !== detailRequestRef.current) return
      setDetail(payload.data as AgentRunDetail)
    } catch (err) {
      if (request !== detailRequestRef.current) return
      setDetailError(err instanceof Error ? err.message : '读取失败')
    } finally {
      if (request === detailRequestRef.current) setDetailLoading(false)
    }
  }, [detailId])

  if (!dashboard.experiment) {
    return (
      <EmptyState
        title="模拟盘还没建实验"
        actions={<Link className={buttonVariants({ variant: 'default', size: 'sm' })} href="/paper">去创建</Link>}
      >
        投资顾问 agent 需要一个运行中的模拟盘实验；建好后每天 17:35 自动生成次日计划。
      </EmptyState>
    )
  }

  const nav = dashboard.nav
  const benchmarkExcess = nav?.returnBp != null && nav.benchmarkReturnBp != null
    ? nav.returnBp - nav.benchmarkReturnBp
    : null
  const returnCents = nav && dashboard.experiment.initialCashCents > 0
    ? nav.totalEquityCents - dashboard.experiment.initialCashCents
    : null

  return (
    <div className="grid gap-3">
      <article className="ck-card ck-hero-card" aria-labelledby="agent-headline">
        <div className="ck-hero-top">
          <span className="ck-hero-kicker">投资顾问 agent</span>
          <div className="ck-hero-meta">
            <span className="inline-flex items-center gap-1 text-caption text-muted-foreground">
              <Bot className="size-3.5" aria-hidden="true" />
              {dashboard.experiment.name}
            </span>
          </div>
        </div>
        <h2 className="ck-hero-claim" id="agent-headline">
          先看判断准不准，再看赚没赚。
        </h2>

        <div className="ck-hero-inset mt-4 grid grid-cols-2 gap-px overflow-hidden rounded-control border bg-border sm:grid-cols-4">
          <HeroStat
            label={`T+${horizon} 方向正确率`}
            value={pct(stats?.directionHitRate)}
            note={`${stats?.directional ?? 0} 条有方向样本 · 空仓 hold 不计`}
            tone={positiveTone(stats?.directionHitRate != null ? stats.directionHitRate - 50 : null)}
          />
          <HeroStat
            label={`T+${horizon} 跑赢基准率`}
            value={pct(stats?.alphaHitRate)}
            note={`${stats?.alphaEvaluated ?? 0} 条 alpha 样本`}
            tone={positiveTone(stats?.alphaHitRate != null ? stats.alphaHitRate - 50 : null)}
          />
          <HeroStat
            label={`T+${horizon} 平均 alpha`}
            value={formatBpPct(stats?.avgAlphaBp)}
            note={`平均收益 ${formatBpPct(stats?.avgReturnBp)}`}
            tone={positiveTone(stats?.avgAlphaBp)}
          />
          <HeroStat
            label="已成交交易"
            value={`${stats?.executed.outcomes ?? 0} 条`}
            note={`alpha ${pct(stats?.executed.alphaHitRate)} · ${formatBpPct(stats?.executed.avgAlphaBp)}`}
          />
        </div>

        <div className="ck-hero-pad-x mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-micro font-medium text-muted-foreground">评估周期</span>
            <Segmented
              label="评估周期"
              options={HORIZONS.map((item) => [item, `T+${item}`] as const)}
              value={horizon}
              onChange={(next) => setHorizon(next)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={busy} onClick={() => trigger('outcomes')}>
              补评到期结果
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => trigger('plan')}>
              <Sparkles /> 立即生成计划
            </Button>
            <Button size="icon-sm" variant="ghost" aria-label="刷新数据" title="刷新数据" onClick={refresh}>
              <RefreshCw />
            </Button>
          </div>
        </div>
        <p role="status" aria-live="polite" aria-atomic="true" className="ck-hero-inset mt-2 min-h-4 text-caption leading-4 text-muted-foreground">
          {queued ?? ''}
        </p>
        {triggerError && <p role="alert" className="ck-form-error ck-hero-pad-x mt-2 text-caption">{triggerError}</p>}
        {nav && (
          <p className="ck-hero-pad-x mt-2 text-caption leading-5 text-muted-foreground">
            主账户总资产 {formatCny(nav.totalEquityCents, true)} · 累计收益{' '}
            <b className={cn('tabular-nums', positiveTone(returnCents))}>{formatSignedCny(returnCents, true)}</b>
            {nav.returnBp != null ? `（${formatBpPct(nav.returnBp)}）` : ''} · 基准 {formatBpPct(nav.benchmarkReturnBp)} · 超额{' '}
            <b className={cn('tabular-nums', positiveTone(benchmarkExcess))}>{formatBpPct(benchmarkExcess)}</b>
          </p>
        )}

        {dashboard.curve.length > 1 && (
          <div className="ck-hero-foot">
            <div className="flex items-center gap-3">
              <Sparkline
                values={dashboard.curve.map((point) => point.totalEquityCents)}
                label={`agent 组合净值 ${dashboard.curve.length} 个交易日`}
                changePct={benchmarkExcess == null ? null : benchmarkExcess / 100}
              />
              <span className="text-caption leading-4 text-muted-foreground">
                主账户净值 · {dashboard.curve.length} 个交易日<br />
                {formatShortDate(dashboard.curve[0].date)} – {formatShortDate(dashboard.curve[dashboard.curve.length - 1].date)}
              </span>
            </div>
            <span className="text-caption text-muted-foreground">
              {dashboard.counts.runs} 次计划 · {dashboard.counts.decisions} 条决策 · {dashboard.counts.executed} 条已委托
              {dashboard.counts.failedRuns > 0 ? ` · ${dashboard.counts.failedRuns} 次失败` : ''}
            </span>
          </div>
        )}
      </article>

      <section className="ck-section" aria-labelledby="agent-accuracy-title">
        <SectionHeader
          id="agent-accuracy-title"
          title={`T+${horizon} 复盘`}
          detail={`方向命中 = 看多后上涨、看空后下跌；alpha 为相对 ${dashboard.experiment.benchmarkCode} 的超额。未执行的判断也计入样本，执行结果单独列出。`}
        />
        {stats && <AccuracyTable stats={stats} horizon={horizon} />}
      </section>

      <section className="ck-section" aria-labelledby="agent-log-title">
        <SectionHeader
          id="agent-log-title"
          title="计划与决策"
          detail="按日看最近 30 次记录（收盘计划与盘中交易）；按决策看最近判断的证据、反证与 T+1/5/20 结果（最多 80 条）。"
          action={(
            <Segmented
              label="查看方式"
              options={[['runs', '按日'], ['decisions', '按决策']] as const}
              value={view}
              onChange={(next) => setView(next)}
            />
          )}
        />

        {view === 'runs' ? (
          <>
            {dashboard.runs.length > 0 && (
              <div className="mb-3">
                <Segmented
                  label="筛选计划"
                  variant="pill"
                  options={[['all', '全部'], ['executed', '有下单'], ['failed', '失败']] as const}
                  value={runFilter}
                  onChange={(next) => setRunFilter(next)}
                >
                  <span className="text-caption text-muted-foreground">最近 30 次内 {filteredRuns.length} 次</span>
                </Segmented>
              </div>
            )}
            {dashboard.runs.length === 0 ? (
              <EmptyState title="还没有计划记录">
                每天收盘后 17:35 生成次日计划，盘中 10:00 / 11:00 / 13:30 / 14:30 自动交易；每次运行都会留在这里，包括失败原因与原始输出。
              </EmptyState>
            ) : filteredRuns.length === 0 ? (
              <EmptyState
                title={runFilter === 'failed' ? '最近 30 次里没有失败的计划' : runFilter === 'executed' ? '最近 30 次里没有已下单计划' : '没有匹配的计划'}
              >
                换一个筛选条件看看；更早的计划不在本页。
              </EmptyState>
            ) : (
              <ul className="ck-card ck-agent-rows overflow-hidden">
                {filteredRuns.map((run) => (
                  <li key={run.id}>
                    <button
                      type="button"
                      className="flex w-full items-start justify-between gap-3 px-4 py-3 text-left hover:bg-muted/40"
                      onClick={() => openRun(run.id)}
                      aria-expanded={detailId === run.id}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption">
                          {run.runKind === 'intraday' ? (
                            <>
                              <b className="font-semibold">{formatShortDate(run.planTradeDate)} {run.slot} 盘中</b>
                              <span className="text-muted-foreground">即时成交</span>
                            </>
                          ) : (
                            <>
                              <b className="font-semibold">{formatShortDate(run.barsDate)} 收盘</b>
                              <span className="text-muted-foreground">→ 计划 {formatShortDate(run.planTradeDate)}</span>
                            </>
                          )}
                          <Tag tone={runStatusTone(run.status)}>{AGENT_RUN_STATUS[run.status] ?? run.status}</Tag>
                          <span className="text-muted-foreground">{run.decisions} 条决策 · {run.executed} 条已委托</span>
                        </div>
                        {run.marketView && <p className="mt-1 line-clamp-1 text-caption leading-5 text-muted-foreground">{run.marketView}</p>}
                        {run.review && <p className="mt-0.5 line-clamp-1 text-caption leading-5 text-muted-foreground">复盘：{run.review}</p>}
                        {(run.errorCode || run.errorMessage) && (
                          <p className="mt-0.5 text-caption text-destructive">{agentFailureLabel(run.errorCode)}</p>
                        )}
                      </div>
                      <span className="shrink-0 text-caption text-muted-foreground">{detailId === run.id ? '收起' : '查看'}</span>
                    </button>
                    {detailId === run.id && (
                      <div className="border-t bg-muted/20 p-3">
                        <RunDetailPanel detail={detail} loading={detailLoading} error={detailError} horizon={horizon} />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          dashboard.recentDecisions.length === 0 ? (
            <EmptyState title="还没有 agent 决策">
              计划生成后，这里会逐条列出买入、卖出与观察判断，并附上事后收益。
            </EmptyState>
          ) : (
            <ul className="ck-card ck-agent-rows overflow-hidden">
              {dashboard.recentDecisions.map((decision) => (
                <DecisionRow decision={decision} horizon={horizon} key={decision.id} />
              ))}
            </ul>
          )
        )}
      </section>
    </div>
  )
}
