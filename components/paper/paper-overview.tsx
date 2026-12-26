import Link from 'next/link'
import { ArrowRight, ChevronDown, Info } from 'lucide-react'
import { Disclosure, EmptyState, SectionHeader } from '@/components/cockpit/bits'
import { buttonVariants } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { dateShanghai, formatBpPct, formatCny, formatPrice, formatShortDate, formatSignedCny, formatTime, formatTimeWithDate } from '@/lib/cockpit/format'
import { riskBlocking } from '@/lib/paper/display'
import type { PaperSummary } from '@/lib/paper/summary'
import { cn } from '@/lib/utils'
import { PaperActions } from './paper-actions'
import { NavChart } from './nav-chart'
import {
  AGENT_ACTION,
  AGENT_RUN_STATUS,
  BENCHMARK_LABEL,
  EXPERIMENT_STATUS,
  ORDER_STATUS,
  RECON_STATUS,
  RISK_LABEL,
  agentDecisionStatusLabel,
  formatNumber,
  positiveTone,
  reasonLabel,
} from './labels'
import { Tag, riskLabel, riskTone, statusTone, type Tone } from './ui'

/**
 * 模拟盘 = 投资顾问实验的记分卡：用户不做任何操作。
 * 页面回答三件事——赚没赚钱（对比上证）、每天做了什么、对照规则基线是否更好。
 */

type PaperAccount = PaperSummary['accounts'][number]
type PaperExperiment = NonNullable<PaperSummary['experiment']>
type PaperDecision = PaperSummary['agent']['decisions'][number]
type OrderItem = PaperSummary['orders']['recent'][number]
type FillItem = PaperSummary['fills']['recent'][number]

function agentActionTone(action: string): Tone {
  if (action === 'buy' || action === 'add') return 'accent'
  if (action === 'reduce' || action === 'exit') return 'warning'
  return 'neutral'
}

function decisionStatusTone(status: string): Tone {
  if (status === 'executed') return 'ok'
  if (status === 'skipped') return 'warning'
  if (status === 'pending') return 'accent'
  return 'neutral'
}

function runStatusTone(status: string): Tone {
  if (status === 'executed') return 'ok'
  if (status === 'failed') return 'critical'
  if (status === 'planning') return 'accent'
  return 'neutral'
}

function accountStatusLabel(status: string): string {
  return status === 'active' ? '运行中' : status === 'paused' ? '已暂停' : status === 'planned' ? '未开始' : '已关闭'
}

function benchmarkLabel(code: string): string {
  return BENCHMARK_LABEL[code] ?? (code || '基准')
}

function Scorecard({ summary, experiment }: { summary: PaperSummary; experiment: PaperExperiment }) {
  const { accounts, nav, metrics, agent } = summary
  const user = accounts.find((account) => account.kind === 'user') ?? null
  const userMetrics = metrics?.accounts.user ?? null
  const totalCents = nav.latest?.totalEquityCents ?? user?.nav?.totalEquityCents ?? user?.cashCents ?? experiment.initialCashCents
  const returnBp = userMetrics?.returnBp ?? user?.cumulativeReturnBp ?? null
  const returnCents = experiment.initialCashCents > 0 ? totalCents - experiment.initialCashCents : null
  const drawdownBp = userMetrics?.maxDrawdownBp ?? user?.nav?.drawdownBp ?? null
  const sharpe = userMetrics?.sharpe ?? null
  const benchmarkCode = metrics?.benchmark.code ?? experiment.benchmarkCode
  const benchmarkName = benchmarkLabel(benchmarkCode)
  const basisNote = metrics?.benchmark.basis === 'price_index' ? '价格指数 · 不含股息' : '基准暂不可用'
  const feesDragBp = userMetrics?.feesDragBp ?? null
  const latestRun = agent.latestRun

  return (
    <article className="ck-card ck-hero-card" aria-labelledby="paper-headline">
      <div className="ck-hero-top">
        <span className="ck-hero-kicker">实验记分卡</span>
        <div className="ck-hero-meta">
          <Tag tone={experiment.status === 'active' ? 'ok' : 'neutral'}>
            {EXPERIMENT_STATUS[experiment.status] ?? experiment.status}
          </Tag>
          <Tag tone={summary.today.isTradingDay ? 'neutral' : 'warning'}>
            {summary.today.isTradingDay ? '今日交易日' : '今日休市'}
          </Tag>
        </div>
      </div>
      <h2 className="ck-hero-claim" id="paper-headline">
        <span className="tabular-nums">{formatCny(totalCents)}</span>
        <span className={cn('ml-2 align-baseline text-title tabular-nums', positiveTone(returnBp))}>
          {formatBpPct(returnBp)}
        </span>
      </h2>
      <p className="ck-hero-pad-x text-caption leading-5 text-muted-foreground">
        初始 {formatCny(experiment.initialCashCents)} · 累计收益{' '}
        <b className={cn('tabular-nums', positiveTone(returnCents))}>{formatSignedCny(returnCents)}</b> ·{' '}
        {nav.latest
          ? `截至 ${formatShortDate(nav.latest.tradeDate)} 收盘${nav.latest.quality === 'warn' ? '（含非该交易日价格）' : ''}`
          : '首次结算后生成净值'}
        {' '}· 投资顾问全权自主操作，你无需确认任何交易
      </p>

      <div className="ck-hero-pad-x">
        <div className="ck-stat-line">
          <div className="ck-stat">
            <span className="ck-stat-label">相对{benchmarkName}</span>
            <span className={cn('ck-stat-value', positiveTone(metrics?.excessBp.user))}>
              {formatBpPct(metrics?.excessBp.user)}
            </span>
            <span className="ck-stat-note">{basisNote}</span>
          </div>
          <div className="ck-stat">
            <span className="ck-stat-label">最大回撤</span>
            <span className="ck-stat-value">{formatBpPct(drawdownBp, false)}</span>
            <span className="ck-stat-note">实验以来</span>
          </div>
          <div className="ck-stat">
            <span className="ck-stat-label">
              <span className="inline-flex items-center gap-1">
                夏普
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label="夏普比率说明"
                        className="inline-flex size-3.5 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <Info className="size-3" aria-hidden="true" />
                      </button>
                    }
                  />
                  <TooltipContent side="top" className="max-w-64 text-caption leading-4">
                    夏普比率 = 年化收益 ÷ 年化波动，无风险利率按 0，衡量每承担 1 单位波动换来多少收益；越高说明盈利过程越平滑。样本不足 252 个交易日时波动很大，只宜参考。
                  </TooltipContent>
                </Tooltip>
              </span>
            </span>
            <span className="ck-stat-value">{sharpe == null ? '—' : sharpe.toFixed(2)}</span>
            <span className="ck-stat-note">{sharpe == null ? '满 252 个交易日才计算' : '无风险利率按 0'}</span>
          </div>
          <div className="ck-stat">
            <span className="ck-stat-label">费用拖累</span>
            <span className="ck-stat-value">{formatBpPct(feesDragBp, false)}</span>
            <span className="ck-stat-note">累计 {formatCny(userMetrics?.totalFeesCents ?? 0)}</span>
          </div>
        </div>
      </div>

      <div className="ck-hero-foot">
        <div className="min-w-0 text-caption leading-5 text-muted-foreground">
          <b className="font-medium text-foreground">{experiment.name}</b>
          {experiment.startedAt && (
            <>
              <span className="mx-1.5">·</span>
              {formatShortDate(dateShanghai(experiment.startedAt))} 起
            </>
          )}
        </div>
        <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="#paper-agent">
          {latestRun ? `最近决策 · ${AGENT_RUN_STATUS[latestRun.status] ?? latestRun.status}` : '查看决策明细'}
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>
    </article>
  )
}

function TextList({ title, items, fallback }: { title: string; items: string[]; fallback: string }) {
  return (
    <div className="grid gap-1">
      <p className="font-medium">{title}</p>
      {items.length ? (
        <ul className="grid gap-0.5 pl-4 text-muted-foreground">
          {items.map((item, index) => (
            <li className="list-disc" key={`${index}-${item}`}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">{fallback}</p>
      )}
    </div>
  )
}

function DecisionDetails({ decision }: { decision: PaperDecision }) {
  const fill = decision.fill
  const planned = decision.plannedPriceCents
  const stop = decision.stopPriceCents
  // 只有买入类决策且止损低于计划价时，「最多亏多少」才有意义。
  const maxLossCents =
    decision.plannedQty != null &&
    decision.plannedQty > 0 &&
    planned != null &&
    stop != null &&
    planned > stop &&
    (decision.action === 'buy' || decision.action === 'add')
      ? (planned - stop) * decision.plannedQty
      : null
  const planBits = [
    decision.plannedQty != null ? `${formatNumber(decision.plannedQty)} 股` : null,
    planned != null ? `计划价 ¥${formatPrice(planned / 100)}` : null,
    stop != null ? `止损 ¥${formatPrice(stop / 100)}` : null,
  ].filter((bit): bit is string => bit !== null)
  // 成交明细已在摘要行展示，这里只回答「是否被执行、为什么」。
  const outcome = fill
    ? '已执行，成交明细见上方。'
    : `执行状态：${agentDecisionStatusLabel(decision.status, false)}${decision.statusReason ? ` · ${reasonLabel(decision.statusReason)}` : ''}`

  return (
    <div className="relative grid gap-2.5 bg-muted/25 px-4 py-3 text-caption leading-5 before:pointer-events-none before:absolute before:inset-x-4 before:top-0 before:h-px before:bg-border before:content-['']">
      <TextList title="证据" items={decision.evidence} fallback="没有留下证据条目。" />
      <TextList title="反证" items={decision.counterEvidence} fallback="没有记录反证。" />
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>何时复核：<span className="text-muted-foreground">{decision.invalidation || '未记录证伪条件。'}</span></span>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>计划：<span className="text-muted-foreground">{planBits.length ? planBits.join(' · ') : '没有下单计划'}</span></span>
        {maxLossCents != null && (
          <span>按计划最多亏：<b className="tabular-nums">{formatCny(maxLossCents)}</b></span>
        )}
      </div>
      <div>执行：<span className="text-muted-foreground">{outcome}</span></div>
    </div>
  )
}

function DecisionRow({ decision }: { decision: PaperDecision }) {
  const fill = decision.fill
  return (
    <li>
      <details className="group">
        <summary className="grid cursor-pointer list-none gap-1.5 px-4 py-3 transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-caption tabular-nums text-muted-foreground">{formatShortDate(decision.decidedForDate)}</span>
            <span className="text-sm font-semibold">{decision.symbolName || decision.symbolCode}</span>
            <code className="text-caption text-muted-foreground">{decision.symbolCode}</code>
            <Tag tone={agentActionTone(decision.action)}>{AGENT_ACTION[decision.action] ?? decision.action}</Tag>
            <Tag tone={decisionStatusTone(decision.status)}>
              {agentDecisionStatusLabel(decision.status, decision.fill != null)}
            </Tag>
            <span className="ml-auto inline-flex items-center gap-1 text-caption text-muted-foreground">
              置信 {decision.conviction}
              <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
            </span>
          </div>
          {decision.thesis && (
            <p className="line-clamp-2 text-body-sm leading-5 text-muted-foreground group-open:line-clamp-none">{decision.thesis}</p>
          )}
          {fill ? (
            <p className="text-caption tabular-nums text-muted-foreground">
              成交 {formatNumber(fill.qty)} 股 × ¥{formatPrice(fill.priceCents / 100)} · 成交额 {formatCny(fill.grossCents)} · 费用 {formatCny(fill.totalFeesCents)}
              {decision.plannedQty != null && decision.plannedQty !== fill.qty ? ` · 计划 ${formatNumber(decision.plannedQty)} 股` : ''}
            </p>
          ) : decision.statusReason ? (
            <p className="text-caption text-muted-foreground">未成交：{reasonLabel(decision.statusReason)}</p>
          ) : null}
        </summary>
        <DecisionDetails decision={decision} />
      </details>
    </li>
  )
}

function AgentSection({ agent }: { agent: PaperSummary['agent'] }) {
  const run = agent.latestRun
  return (
    <section id="paper-agent" className="ck-section scroll-mt-24" aria-labelledby="paper-agent-title">
      <SectionHeader
        id="paper-agent-title"
        title="投资顾问的决策与执行"
        detail="每个交易日收盘后自动生成计划，次日开盘前自动下单，16:20 按官方开盘价结算；盘中 10:00 / 11:00 / 13:30 / 14:30 也会按最新快照价自动交易；置信度是模型自评，不是胜率承诺。"
        action={
          <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/paper/agent">
            完整战绩
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Link>
        }
      />
      {!run && agent.decisions.length === 0 ? (
        <EmptyState title="还没有决策">
          投资顾问还没有生成计划；每个交易日收盘后自动运行，不需要你操作。
        </EmptyState>
      ) : (
        <>
          {run && (
            <div className="ck-card ck-card-pad">
              <div className="flex flex-wrap items-center gap-2">
                <Tag tone={runStatusTone(run.status)}>{AGENT_RUN_STATUS[run.status] ?? run.status}</Tag>
                <span className="text-caption text-muted-foreground">
                  {run.runKind === 'intraday'
                    ? `${formatShortDate(run.planTradeDate)} ${run.slot} 盘中交易 · ${formatTime(run.createdAt)} 生成`
                    : `${formatShortDate(run.barsDate)} 收盘生成 · 计划 ${formatShortDate(run.planTradeDate)} 下单 · ${formatTime(run.createdAt)}`}
                </span>
              </div>
              {run.marketView && (
                <p className="mt-2 whitespace-pre-line text-body-sm leading-6 text-muted-foreground">{run.marketView}</p>
              )}
            </div>
          )}
          {agent.decisions.length > 0 && (
            <ul className="ck-card ck-agent-rows mt-3 overflow-hidden">
              {agent.decisions.map((decision) => <DecisionRow decision={decision} key={decision.id} />)}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

function PositionsSection({
  account,
  sleeve,
  livePricing,
}: {
  account: PaperAccount
  sleeve: PaperSummary['sleeve']
  livePricing: boolean
}) {
  const positionValueCents = account.positions.reduce((sum, position) => sum + (position.marketValueCents ?? 0), 0)
  // 盘中快照下历史 nav 权益已过期，权重分母改用现金 + 冻结 + 实时市值
  const totalEquityCents = livePricing
    ? account.cashCents + account.frozenCashCents + positionValueCents
    : account.nav?.totalEquityCents ?? account.cashCents + positionValueCents
  const weightPct = totalEquityCents > 0 ? (positionValueCents / totalEquityCents) * 100 : null
  const pricedPositions = account.positions.filter((position) => position.unrealizedCents != null)
  const unrealizedCents = pricedPositions.reduce((sum, position) => sum + (position.unrealizedCents ?? 0), 0)
  const unrealizedCostCents = pricedPositions.reduce((sum, position) => sum + position.remainingCostCents, 0)
  const unrealizedPct = pricedPositions.length > 0 && unrealizedCostCents > 0
    ? (unrealizedCents / unrealizedCostCents) * 100
    : null
  const unrealizedDetail = pricedPositions.length === 0
    ? '浮动盈亏 —'
    : `浮动盈亏 ${formatSignedCny(unrealizedCents)}${unrealizedPct == null ? '' : `（${formatBpPct(unrealizedPct * 100)}）`}`
  const detail = `${
    sleeve
      ? `卫星 ${(sleeve.satelliteUsedBp / 100).toFixed(1)}% / ${(sleeve.satelliteCapBp / 100).toFixed(0)}% · 核心现金 ${formatCny(sleeve.coreCashCents)} · 持仓市值 ${formatCny(positionValueCents)}`
      : `现金 ${formatCny(account.cashCents)} · 持仓市值 ${formatCny(positionValueCents)} · 仓位 ${weightPct == null ? '—' : `${weightPct.toFixed(1)}%`}`
  } · ${unrealizedDetail}`
  return (
    <section className="ck-section" aria-labelledby="paper-positions-title">
      <SectionHeader
        id="paper-positions-title"
        title="当前持仓"
        detail={detail}
        action={sleeve && sleeve.overBp > 0 ? <Tag tone="warning">卫星超限</Tag> : undefined}
      />
      {account.positions.length === 0 ? (
        <EmptyState title="空仓">
          投资顾问还没有建仓；观望也是决策的一部分。
        </EmptyState>
      ) : (
        <div className="ck-card ck-card-pad">
          <div className="overflow-x-auto">
            <table className="w-full text-caption">
              <thead>
                <tr className="text-muted-foreground">
                  <th scope="col" className="py-1.5 pr-3 text-left font-medium">标的</th>
                  <th scope="col" className="px-3 py-1.5 text-left font-medium">股数</th>
                  <th scope="col" className="px-3 py-1.5 text-left font-medium">成本价</th>
                  <th scope="col" className="px-3 py-1.5 text-left font-medium">最新价</th>
                  <th scope="col" className="px-3 py-1.5 text-left font-medium">市值</th>
                  <th scope="col" className="px-3 py-1.5 text-left font-medium">浮动盈亏</th>
                  <th scope="col" className="py-1.5 pl-3 text-left font-medium">权重</th>
                </tr>
              </thead>
              <tbody>
                {account.positions.map((position) => (
                  <tr className="border-t" key={position.symbolCode}>
                    <td className="py-1.5 pr-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <b className="font-medium">{position.symbolName || position.symbolCode}</b>
                        <code className="text-micro text-muted-foreground">{position.symbolCode}</code>
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-left tabular-nums">
                      {formatNumber(position.totalQty)}
                      {position.frozenQty > 0 && (
                        <span className="block text-micro text-muted-foreground">
                          可卖 {formatNumber(position.availableQty)} · 冻结 {formatNumber(position.frozenQty)}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-left tabular-nums">¥{formatPrice(position.avgCostCents / 100)}</td>
                    <td className="px-3 py-1.5 text-left tabular-nums">
                      {position.priceCents == null ? '缺价' : `¥${formatPrice(position.priceCents / 100)}`}
                      {position.priceCents != null && (position.priceAt ? (
                        <span className="block text-micro text-muted-foreground">
                          行情 {formatTimeWithDate(position.priceAt)}
                        </span>
                      ) : position.stalePrice && position.priceDate ? (
                        <span className="ck-stale-tag">按 {formatShortDate(position.priceDate)}</span>
                      ) : position.priceDate ? (
                        <span className="block text-micro text-muted-foreground">
                          收盘 {formatShortDate(position.priceDate)}
                        </span>
                      ) : null)}
                    </td>
                    <td className="px-3 py-1.5 text-left tabular-nums">
                      {position.marketValueCents == null ? '—' : formatCny(position.marketValueCents)}
                    </td>
                    <td className="px-3 py-1.5 text-left tabular-nums">
                      {position.unrealizedCents == null ? (
                        '—'
                      ) : (
                        <>
                          <span className={positiveTone(position.unrealizedCents)}>{formatCny(position.unrealizedCents)}</span>
                          {position.unrealizedPct != null && (
                            <span className={cn('block text-micro', positiveTone(position.unrealizedPct))}>
                              {formatBpPct(position.unrealizedPct * 100)}
                            </span>
                          )}
                        </>
                      )}
                    </td>
                    <td className="py-1.5 pl-3 text-left tabular-nums">
                      {position.weightPct == null ? '—' : `${position.weightPct.toFixed(1)}%`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-1.5 text-caption leading-5 text-muted-foreground">
            {livePricing
              ? '市值按最新价估值（盘中优先实时快照）；缺价持仓不计入市值、权重与浮动盈亏。'
              : '市值按最近收盘价估值；缺价持仓不计入市值、权重与浮动盈亏。'}
            {sleeve && ` 核心-卫星口径：全部持股合计为卫星仓（上限 ${(sleeve.satelliteCapBp / 100).toFixed(0)}%），其余现金为核心仓；超限时只拒绝新买入，不强制卖出。`}
          </p>
        </div>
      )}
    </section>
  )
}

function BaselineSection({ summary }: { summary: PaperSummary }) {
  const user = summary.accounts.find((account) => account.kind === 'user') ?? null
  const shadow = summary.accounts.find((account) => account.kind === 'shadow') ?? null
  if (!user && !shadow) return null
  const shadowTotal = shadow?.nav?.totalEquityCents ?? shadow?.cashCents ?? null
  const shadowReturnBp = shadow?.cumulativeReturnBp ?? null
  const userReturnBp = user?.cumulativeReturnBp ?? null
  const deltaBp = userReturnBp != null && shadowReturnBp != null ? userReturnBp - shadowReturnBp : null
  const shadowFills = summary.metrics?.accounts.shadow.fillCount ?? null
  return (
    <section className="ck-section" aria-labelledby="paper-baseline-title">
      <SectionHeader
        id="paper-baseline-title"
        title="对照 · 规则基线"
        detail="影子账户只自动执行规则引擎给出的候选卡，与投资顾问同一行情、同一初始资金。"
      />
      <div className="ck-card ck-card-pad">
        <div className="ck-stat-line ck-stat-line--flush">
          <div className="ck-stat">
            <span className="ck-stat-label">规则基线总资产</span>
            <span className="ck-stat-value">{shadowTotal == null ? '—' : formatCny(shadowTotal)}</span>
            <span className="ck-stat-note">
              {shadow
                ? `${accountStatusLabel(shadow.status)} · ${shadow.positions.length ? `${shadow.positions.length} 只持仓` : '空仓'}`
                : '尚无影子账户'}
            </span>
          </div>
          <div className="ck-stat">
            <span className="ck-stat-label">规则基线累计</span>
            <span className={cn('ck-stat-value', positiveTone(shadowReturnBp))}>{formatBpPct(shadowReturnBp)}</span>
            <span className="ck-stat-note">{shadowFills == null ? '成交数暂不可用' : `${shadowFills} 笔成交`}</span>
          </div>
          <div className="ck-stat">
            <span className="ck-stat-label">投资顾问相对基线</span>
            <span className={cn('ck-stat-value', positiveTone(deltaBp))}>{formatBpPct(deltaBp)}</span>
            <span className="ck-stat-note">累计收益差</span>
          </div>
        </div>
        <p className="mt-3 text-caption leading-5 text-muted-foreground">
          影子账户长期空仓意味着规则引擎没有给出候选卡，不是执行故障；它只代表「纯规则」这条线的表现。
        </p>
      </div>
    </section>
  )
}

function OrderRow({ order }: { order: OrderItem }) {
  return (
    <li className="flex items-start justify-between gap-3 border-t px-4 py-2.5 first:border-t-0">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-1.5 text-body-sm">
          <b className="font-medium">{order.symbolName || order.symbolCode}</b>
          <Tag tone={order.side === 'buy' ? 'accent' : 'neutral'}>{order.side === 'buy' ? '买入' : '卖出'}</Tag>
          <span className="text-muted-foreground">{formatNumber(order.qty)} 股</span>
        </p>
        <p className="mt-0.5 text-caption text-muted-foreground">
          目标 {formatShortDate(order.targetTradeDate)} · {formatTime(order.createdAt)}
          {order.rejectCode ? ` · ${order.rejectCode}` : ''}
        </p>
      </div>
      <Tag tone={statusTone(order.status)}>{ORDER_STATUS[order.status] ?? order.status}</Tag>
    </li>
  )
}

function FillRow({ fill }: { fill: FillItem }) {
  const grossCents = fill.priceCents * fill.qty
  const netCents = fill.side === 'buy' ? grossCents + fill.totalFeesCents : grossCents - fill.totalFeesCents
  const perShare = fill.qty > 0 ? netCents / fill.qty / 100 : null
  return (
    <li className="flex items-start justify-between gap-3 border-t px-4 py-2.5 first:border-t-0">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-1.5 text-body-sm">
          <b className="font-medium">{fill.symbolName || fill.symbolCode}</b>
          <Tag tone={fill.side === 'buy' ? 'accent' : 'neutral'}>{fill.side === 'buy' ? '买入' : '卖出'}</Tag>
          <span className="text-muted-foreground">{formatNumber(fill.qty)} 股</span>
        </p>
        <p className="mt-0.5 flex flex-wrap gap-x-2 text-caption text-muted-foreground">
          <span>{formatShortDate(fill.tradeDate)}</span>
          <span>成交价 ¥{formatPrice(fill.priceCents / 100)}</span>
          <span>成交额 {formatCny(grossCents)}</span>
          <span>费用 {formatCny(fill.totalFeesCents)}</span>
        </p>
        <p className="mt-0.5 text-caption text-muted-foreground">
          {fill.side === 'buy'
            ? `含费成本 ¥${formatPrice(perShare)}/股`
            : `净入 ${formatCny(netCents)} · 净价 ¥${formatPrice(perShare)}/股`}
        </p>
      </div>
      <Tag tone={fill.priceBasis === 'manual' ? 'warning' : 'ok'}>
        {fill.priceBasis === 'official_daily_open'
          ? '官方开盘'
          : fill.priceBasis === 'intraday_quote' ? '盘中快照' : '人工价'}
      </Tag>
    </li>
  )
}

function LedgerBlock({ orders, fills }: { orders: PaperSummary['orders']; fills: PaperSummary['fills'] }) {
  const orderTop = orders.recent.slice(0, 5)
  const orderRest = orders.recent.slice(5)
  const fillTop = fills.recent.slice(0, 5)
  const fillRest = fills.recent.slice(5)
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <div>
        <h3 className="type-section-title">
          委托{orders.openCount ? ` · ${orders.openCount} 笔在途` : ''}
        </h3>
        <p className="mt-0.5 text-caption leading-5 text-muted-foreground">
          计划在目标交易日开盘前自动下单，16:20 按官方开盘价结算；盘中交易按快照价立即成交，不需要人工确认；列表最多 8 笔，在途优先。
        </p>
        {orders.recent.length === 0 ? (
          <EmptyState title="还没有委托">投资顾问生成买入或卖出计划后会出现在这里。</EmptyState>
        ) : (
          <>
            <ul className="ck-card mt-2 overflow-hidden">{orderTop.map((order) => <OrderRow order={order} key={order.id} />)}</ul>
            {orderRest.length > 0 && (
              <Disclosure className="mt-2" title={`另外 ${orderRest.length} 笔委托`} hint="更早的批次">
                <ul className="divide-y overflow-hidden rounded-card border bg-card">
                  {orderRest.map((order) => <OrderRow order={order} key={order.id} />)}
                </ul>
              </Disclosure>
            )}
          </>
        )}
      </div>
      <div>
        <h3 className="type-section-title">成交</h3>
        <p className="mt-0.5 text-caption leading-5 text-muted-foreground">
          收盘计划在 16:20 按官方日线开盘价结算，盘中交易按当下快照价立即成交；成交额 = 价 × 股数，含费成本另计。列表最多 8 笔。
        </p>
        {fills.recent.length === 0 ? (
          <EmptyState title="还没有成交">委托在 16:20 结算成交后才会出现在这里。</EmptyState>
        ) : (
          <>
            <ul className="ck-card mt-2 overflow-hidden">{fillTop.map((fill) => <FillRow fill={fill} key={fill.id} />)}</ul>
            {fillRest.length > 0 && (
              <Disclosure className="mt-2" title={`另外 ${fillRest.length} 笔成交`} hint="更早的批次">
                <ul className="divide-y overflow-hidden rounded-card border bg-card">
                  {fillRest.map((fill) => <FillRow fill={fill} key={fill.id} />)}
                </ul>
              </Disclosure>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function MetricsDetail({ summary }: { summary: PaperSummary }) {
  const metrics = summary.metrics
  const userMetrics = metrics?.accounts.user ?? null
  if (!metrics) {
    return (
      <p className="text-caption text-muted-foreground">
        {summary.metricsError ? `指标暂不可用：${summary.metricsError}` : '指标尚未计算。'}
      </p>
    )
  }
  return (
    <>
      <div className="ck-stat-line ck-stat-line--flush">
        <div className="ck-stat">
          <span className="ck-stat-label">年化收益</span>
          <span className="ck-stat-value">
            {userMetrics?.annualizedReturnBp == null ? '—' : formatBpPct(userMetrics.annualizedReturnBp)}
          </span>
          <span className="ck-stat-note">{userMetrics?.annualizedReturnBp == null ? '不足 252 个交易日不年化' : '按 252 日'}</span>
        </div>
        <div className="ck-stat">
          <span className="ck-stat-label">费用拖累</span>
          <span className="ck-stat-value">{formatBpPct(userMetrics?.feesDragBp, false)}</span>
          <span className="ck-stat-note">累计 {formatCny(userMetrics?.totalFeesCents ?? 0)}</span>
        </div>
      </div>
      {metrics.notes.length > 0 && (
        <ul className="mt-2 space-y-1 text-caption leading-5 text-muted-foreground">
          {metrics.notes.map((note) => <li key={note}>· {note}</li>)}
        </ul>
      )}
      <p className="mt-2 text-caption leading-5 text-muted-foreground">{metrics.sample.rules}</p>
    </>
  )
}

function ExperimentLedger({
  summary,
  experiment,
  onChanged,
}: {
  summary: PaperSummary
  experiment: PaperExperiment
  onChanged: () => Promise<void> | void
}) {
  const { accounts, reconciliation, reviews } = summary
  const reconIssues: Array<{ label: string; status: string }> = []
  if (reconciliation.user && reconciliation.user.status !== 'pass') {
    reconIssues.push({ label: '投资顾问账户', status: reconciliation.user.status })
  }
  if (reconciliation.shadow && reconciliation.shadow.status !== 'pass') {
    reconIssues.push({ label: '影子账户', status: reconciliation.shadow.status })
  }
  const hint = reconIssues.length
    ? `对账：${reconIssues.map((item) => `${item.label} ${RECON_STATUS[item.status] ?? item.status}`).join(' · ')}`
    : '委托 · 成交 · 风险 · 对账 · 复盘'
  return (
    <section className="ck-section" aria-label="实验台账">
      <Disclosure title="实验台账" hint={hint} headingLevel={2} keepMounted={false}>
        <div className="grid gap-4">
          <LedgerBlock orders={summary.orders} fills={summary.fills} />

          <div className="grid gap-3 lg:grid-cols-2">
            <div>
              <h3 className="type-section-title">风险状态</h3>
              <p className="mt-0.5 text-caption leading-5 text-muted-foreground">
                投资顾问账户停牌或数据失败时，新决策不会成交；影子账户的风控只影响它自己的自动执行。
              </p>
              <div className="mt-2 grid gap-3 rounded-control border p-3">
                {accounts.map((account) => (
                  <div className="flex items-start justify-between gap-3" key={account.id}>
                    <div>
                      <p className="text-body-sm font-medium">
                        {account.kind === 'user' ? '投资顾问账户' : '规则基线账户'}
                      </p>
                      <p className="mt-0.5 text-caption leading-5 text-muted-foreground">
                        {RISK_LABEL[account.risk.dataQuality] ?? account.risk.dataQuality}
                        {account.risk.missingPriceSince ? ` · 缺价自 ${formatShortDate(account.risk.missingPriceSince)}` : ''}
                        {account.risk.killReason ? ` · ${account.risk.killReason}` : ''}
                      </p>
                    </div>
                    <Tag tone={riskTone(account.risk)}>{riskLabel(account.risk)}</Tag>
                  </div>
                ))}
              </div>
            </div>
            <div>
              <h3 className="type-section-title">对账</h3>
              <p className="mt-0.5 text-caption leading-5 text-muted-foreground">现金、持仓、净值三者必须一致；不平衡会触发停牌，先修复再继续。</p>
              {!reconciliation.user && !reconciliation.shadow ? (
                <EmptyState title="尚无对账记录">每日收盘结算后写入；缺价时保留挂起状态。</EmptyState>
              ) : (
                <div className="mt-2 grid gap-3 rounded-control border p-3">
                  {[
                    ['投资顾问账户', reconciliation.user],
                    ['规则基线账户', reconciliation.shadow],
                  ].map(([label, record]) => {
                    const row = record as PaperSummary['reconciliation']['user']
                    return (
                      <div className="flex items-start justify-between gap-3" key={label as string}>
                        <div>
                          <p className="text-body-sm font-medium">{label as string}</p>
                          <p className="mt-0.5 text-caption text-muted-foreground">
                            {row ? `${formatShortDate(row.tradeDate)} · 差额 ${formatCny(row.mismatchCents)}` : '尚无记录'}
                          </p>
                        </div>
                        <Tag tone={row ? statusTone(row.status) : 'neutral'}>
                          {row ? RECON_STATUS[row.status] ?? row.status : '未对账'}
                        </Tag>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          <div>
            <h3 className="type-section-title">复盘</h3>
            <p className="mt-0.5 text-caption leading-5 text-muted-foreground">先看事实与偏离，再解释；没有样本就不下有效性结论。</p>
            {!reviews.daily && !reviews.weekly ? (
              <EmptyState title="还没有复盘">
                每个交易日收盘后生成当日复盘，周六生成周复盘。没有复盘时不补写故事。
              </EmptyState>
            ) : (
              <div className="mt-2 grid gap-3 lg:grid-cols-2">
                {[reviews.daily, reviews.weekly].filter(Boolean).map((review) => {
                  const item = review as NonNullable<typeof reviews.daily>
                  return (
                    <article className="rounded-control border p-3" key={item.id}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="text-body font-semibold">{item.kind === 'daily' ? '本日复盘' : '本周复盘'}</h4>
                        <Tag tone="neutral">{formatShortDate(item.periodStart)}–{formatShortDate(item.periodEnd)}</Tag>
                      </div>
                      <p className="mt-2 whitespace-pre-line text-caption leading-6 text-muted-foreground">
                        {item.narrative || '本期只记录事实，没有生成叙述。'}
                      </p>
                      <div className="ck-stat-line">
                        <div className="ck-stat">
                          <span className="ck-stat-label">投资顾问净值</span>
                          <span className="ck-stat-value">{item.actualNavCents == null ? '—' : formatCny(item.actualNavCents)}</span>
                        </div>
                        <div className="ck-stat">
                          <span className="ck-stat-label">影子净值</span>
                          <span className="ck-stat-value">{item.shadowNavCents == null ? '—' : formatCny(item.shadowNavCents)}</span>
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </div>

          <Disclosure title="指标明细" hint="年化 · 费用 · 统计口径" headingLevel={3} keepMounted={false}>
            <MetricsDetail summary={summary} />
          </Disclosure>

          {experiment.status === 'active' && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
              <p className="text-caption leading-5 text-muted-foreground">
                暂停会吊销自动交易授权、撤销 09:15 前未结算委托；已有持仓与净值照常保留。
              </p>
              <PaperActions
                experimentId={experiment.id}
                status={experiment.status}
                initialCashCents={experiment.initialCashCents}
                policyVersion={experiment.policyVersion}
                riskTier={experiment.riskTier}
                latestPolicyVersion={summary.latestPolicyVersion}
                onChanged={onChanged}
              />
            </div>
          )}
        </div>
      </Disclosure>
    </section>
  )
}

/** 顶部固定状态条：一句风险声明 + 运行状态 + 净值/超额 + 暂停/恢复。 */
function PaperStatusBar({
  summary,
  experiment,
  onChanged,
}: {
  summary: PaperSummary
  experiment: PaperExperiment
  onChanged: () => Promise<void> | void
}) {
  const { accounts, nav, metrics } = summary
  const user = accounts.find((account) => account.kind === 'user') ?? null
  const userMetrics = metrics?.accounts.user ?? null
  const totalCents = nav.latest?.totalEquityCents ?? user?.nav?.totalEquityCents ?? user?.cashCents ?? experiment.initialCashCents
  const returnBp = userMetrics?.returnBp ?? user?.cumulativeReturnBp ?? null
  const benchmarkCode = metrics?.benchmark.code ?? experiment.benchmarkCode
  const benchmarkName = benchmarkLabel(benchmarkCode)
  const running = experiment.status === 'active'
  return (
    <div className="sticky top-0 z-20 -mx-1 mb-2 bg-background/95 px-1 py-2 backdrop-blur supports-[backdrop-filter]:bg-background/85">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-caption font-medium text-muted-foreground">
          <Info className="size-3" aria-hidden="true" />
          虚拟资金 · 不构成投资建议
        </span>
        <Tag tone={running ? 'ok' : experiment.status === 'planned' ? 'neutral' : 'warning'}>
          {running ? '运行中' : accountStatusLabel(experiment.status)}
        </Tag>
        <span className="text-caption text-muted-foreground">
          净值{' '}
          <b className="tabular-nums text-foreground">{formatCny(totalCents)}</b>{' '}
          <span className={cn('tabular-nums', positiveTone(returnBp))}>{formatBpPct(returnBp)}</span>
        </span>
        <span className="hidden text-caption text-muted-foreground sm:inline">
          较{benchmarkName}{' '}
          <b className={cn('tabular-nums', positiveTone(metrics?.excessBp.user))}>{formatBpPct(metrics?.excessBp.user)}</b>
        </span>
        {running && (
          <div className="ml-auto">
            <PaperActions
              compact
              experimentId={experiment.id}
              status={experiment.status}
              initialCashCents={experiment.initialCashCents}
              policyVersion={experiment.policyVersion}
              riskTier={experiment.riskTier}
              latestPolicyVersion={summary.latestPolicyVersion}
              onChanged={onChanged}
            />
          </div>
        )}
      </div>
    </div>
  )
}

/** 今日计划：投资顾问当天会做什么、有什么异常，全部自动执行，不需要用户操作。 */
function TodayPlanSection({ summary }: { summary: PaperSummary }) {
  const { today } = summary
  const toneFor = (kind: PaperSummary['today']['todos'][number]['kind']): Tone =>
    kind === 'warning' ? 'warning' : kind === 'action' ? 'accent' : 'neutral'
  return (
    <section className="ck-section" aria-labelledby="paper-today-title">
      <SectionHeader
        id="paper-today-title"
        title="今日计划"
        detail={`${today.isTradingDay ? '交易日' : '休市'} · 盘前复核截止 ${today.cutoffAt} · 全部操作由投资顾问自主执行`}
      />
      <div className="ck-card ck-card-pad">
        <p className="text-sm font-semibold">{today.headline}</p>
        {today.todos.length > 0 && (
          <ul className="mt-2 grid gap-1.5">
            {today.todos.map((todo, index) => (
              <li className="flex flex-wrap items-baseline gap-x-2 text-caption leading-5" key={`${todo.label}-${index}`}>
                <Tag tone={toneFor(todo.kind)}>{todo.kind === 'warning' ? '注意' : todo.kind === 'action' ? '待办' : '信息'}</Tag>
                <span className="font-medium">{todo.label}</span>
                {todo.detail && <span className="text-muted-foreground">{todo.detail}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

export function PaperOverview({
  summary,
  onChanged,
  livePricing = false,
}: {
  summary: PaperSummary
  onChanged: () => Promise<void> | void
  /** 摘要按盘中快照估值时，持仓区据此切换权益分母与口径文案。 */
  livePricing?: boolean
}) {
  const { experiment, accounts } = summary
  if (!experiment) return null
  const user = accounts.find((account) => account.kind === 'user') ?? null
  const userBlocked = Boolean(user && riskBlocking(user.risk))
  const blockedReason = user
    ? user.risk.killReason
      ? reasonLabel(user.risk.killReason)
      : user.risk.dataQuality === 'fail'
        ? user.risk.missingPriceSince ? `缺价自 ${formatShortDate(user.risk.missingPriceSince)}` : '数据质量失败'
        : null
    : null

  return (
    <div className="grid grid-cols-1 gap-1">
      {/* 显式单列 = minmax(0,1fr)：隐式 auto 列会被持仓表 min-content 撑宽，窄屏整页溢出 */}
      <PaperStatusBar summary={summary} experiment={experiment} onChanged={onChanged} />

      {summary.metricsError && (
        <div className="ck-error-banner">指标暂不可用：{summary.metricsError}</div>
      )}

      {experiment.status !== 'active' && (
        <div className="ck-card ck-card-pad mb-2 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold">
              实验{EXPERIMENT_STATUS[experiment.status] ?? experiment.status} · 投资顾问暂停生成决策
            </p>
            <p className="mt-0.5 text-caption leading-5 text-muted-foreground">
              {experiment.pauseReason || '恢复实验后才会继续生成并执行决策。'}
            </p>
          </div>
          <PaperActions
            experimentId={experiment.id}
            status={experiment.status}
            initialCashCents={experiment.initialCashCents}
            policyVersion={experiment.policyVersion}
            riskTier={experiment.riskTier}
            latestPolicyVersion={summary.latestPolicyVersion}
            onChanged={onChanged}
          />
        </div>
      )}

      {userBlocked && (
        <div className="ck-error-banner">
          投资顾问账户风控停牌{blockedReason ? `：${blockedReason}` : ''}。停牌解除前，新决策不会成交。
        </div>
      )}

      <Scorecard summary={summary} experiment={experiment} />

      <TodayPlanSection summary={summary} />

      {user && <PositionsSection account={user} sleeve={summary.sleeve} livePricing={livePricing} />}

      <section className="ck-section" aria-labelledby="paper-nav-title">
        <SectionHeader
          id="paper-nav-title"
          title="净值走势"
          detail="投资顾问、规则基线与上证指数（后两者按区间起点净值折算）同期对比；规则基线是只执行规则引擎候选卡的影子账户。悬停或聚焦图表查看逐日明细。"
        />
        <div className="ck-card ck-card-pad">
          <NavChart
            series={summary.nav.series}
            shadowSeries={summary.nav.shadowSeries}
            benchmarkName={benchmarkLabel(summary.metrics?.benchmark.code ?? experiment.benchmarkCode)}
          />
        </div>
      </section>

      <AgentSection agent={summary.agent} />

      <BaselineSection summary={summary} />

      <ExperimentLedger summary={summary} experiment={experiment} onChanged={onChanged} />
    </div>
  )
}
