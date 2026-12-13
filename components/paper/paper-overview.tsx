import Link from 'next/link'
import { ArrowRight, CircleDashed, Info } from 'lucide-react'
import { Disclosure, EmptyState, SectionHeader } from '@/components/cockpit/bits'
import { buttonVariants } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { dateShanghai, formatBpPct, formatCny, formatPrice, formatShortDate, formatTime, formatTimeWithDate } from '@/lib/cockpit/format'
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
  gateDecisionLabel,
  positiveTone,
  reasonLabel,
} from './labels'
import { Tag, riskLabel, riskTone, statusTone, type Tone } from './ui'

/**
 * 模拟盘 = 投资经理实验的记分卡：用户不做任何操作。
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

function GateBlock({ report }: { report: NonNullable<PaperSummary['gates']>['l1'] }) {
  const label = report.gate === 'L1_TO_L2' ? '阶段一 · 过程与完整性' : '阶段二 · 绩效与校准'
  const ratio = report.totalRatioBp / 100
  const tone = report.decision === 'pass' ? 'ok' : report.decision === 'blocked' ? 'warning' : 'critical'
  return (
    <div className="rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{label}</h4>
        <Tag tone={tone}>{gateDecisionLabel(report.decision)}</Tag>
      </div>
      <div className="mt-2">
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>加权得分 {ratio.toFixed(0)} / 100</span>
          <span>门槛 ≥80</span>
        </div>
        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={`阶段门得分 ${ratio.toFixed(0)} 分`}>
          <span
            className={cn('block h-full rounded-full', tone === 'ok' ? 'bg-positive' : tone === 'warning' ? 'bg-chart-5' : 'bg-destructive')}
            style={{ width: `${Math.min(100, Math.max(0, ratio))}%` }}
          />
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5 text-[12px]">
        <div>
          <dt className="text-muted-foreground">已积累交易日</dt>
          <dd className="font-medium tabular-nums">{report.sample.validDays} · {report.sample.required}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">最后一张卡满 60 日</dt>
          <dd className="font-medium">{report.sample.lastCardMature60 ? '是' : '否'}</dd>
        </div>
      </dl>
      {report.failedCriteria.length > 0 && (
        <div className="mt-3 border-t pt-2">
          <p className="text-[11px] font-medium text-destructive">未达标项</p>
          <ul className="mt-1 space-y-1 text-[12px] leading-5 text-muted-foreground">
            {report.failedCriteria.slice(0, 6).map((item) => <li key={item}>· {item}</li>)}
          </ul>
        </div>
      )}
      {report.blockedBy.length > 0 && (
        <div className="mt-2">
          <p className="text-[11px] font-medium text-chart-5">待补证据</p>
          <ul className="mt-1 space-y-1 text-[12px] leading-5 text-muted-foreground">
            {report.blockedBy.slice(0, 5).map((item) => <li key={item}>· {item}</li>)}
          </ul>
        </div>
      )}
      <div className="mt-3 grid gap-1.5 border-t pt-2">
        {report.dimensions.map((dim) => (
          <div className="flex items-center gap-2 text-[11px]" key={dim.key}>
            <span className="w-20 flex-none text-muted-foreground">{dim.label}</span>
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
              <span
                className={cn('block h-full rounded-full', dim.status === 'pass' ? 'bg-positive' : dim.status === 'pending' ? 'bg-chart-5' : 'bg-destructive')}
                style={{ width: `${Math.min(100, (dim.ratioBp ?? 0) / 100)}%` }}
              />
            </span>
            <span className="w-9 text-right tabular-nums text-muted-foreground">
              {dim.ratioBp == null ? '—' : `${Math.round(dim.ratioBp / 100)}%`}
            </span>
            <span className="w-7 text-right tabular-nums text-muted-foreground">{dim.weight}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function Scorecard({ summary, experiment }: { summary: PaperSummary; experiment: PaperExperiment }) {
  const { accounts, nav, metrics, agent } = summary
  const user = accounts.find((account) => account.kind === 'user') ?? null
  const userMetrics = metrics?.accounts.user ?? null
  const totalCents = nav.latest?.totalEquityCents ?? user?.nav?.totalEquityCents ?? user?.cashCents ?? experiment.initialCashCents
  const returnBp = userMetrics?.returnBp ?? user?.cumulativeReturnBp ?? null
  const drawdownBp = userMetrics?.maxDrawdownBp ?? user?.nav?.drawdownBp ?? null
  const sharpe = userMetrics?.sharpe ?? null
  const benchmarkCode = metrics?.benchmark.code ?? experiment.benchmarkCode
  const benchmarkName = BENCHMARK_LABEL[benchmarkCode] ?? (benchmarkCode || '基准')
  const validDays = metrics?.sample.validDays ?? experiment.validDays
  const sufficient = metrics?.sample.sufficientForDescriptive
  const targetDd = experiment.targets.maxDrawdownBp
  const targetSharpe = experiment.targets.minSharpe
  const basisNote = metrics?.benchmark.basis === 'price_index'
    ? '价格指数 · 不含股息'
    : metrics?.benchmark.basis === 'total_return_index'
      ? '全收益指数'
      : '基准暂不可用'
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
        <span className={cn('ml-2 align-baseline text-base tabular-nums', positiveTone(returnBp))}>
          {formatBpPct(returnBp)}
        </span>
      </h2>
      <p className="ck-hero-pad-x text-[12px] leading-5 text-muted-foreground">
        初始 {formatCny(experiment.initialCashCents)} ·{' '}
        {nav.latest
          ? `截至 ${formatShortDate(nav.latest.tradeDate)} 收盘${nav.latest.quality === 'warn' ? '（含非该交易日价格）' : ''}`
          : '首次结算后生成净值'}
        {' '}· 投资经理全权自主操作，你无需确认任何交易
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
            <span className="ck-stat-note">{targetDd ? `实验以来 · 门槛 ≤${(targetDd / 100).toFixed(0)}%` : '实验以来'}</span>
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
                  <TooltipContent side="top" className="max-w-64 text-[11px] leading-4">
                    夏普比率 = 年化收益 ÷ 年化波动，无风险利率按 0，衡量每承担 1 单位波动换来多少收益；越高说明盈利过程越平滑。它也是实验阶段门的一项，样本不足 252 个交易日时波动很大，只宜参考。
                  </TooltipContent>
                </Tooltip>
              </span>
            </span>
            <span className="ck-stat-value">{sharpe == null ? '—' : sharpe.toFixed(2)}</span>
            <span className="ck-stat-note">
              {sharpe == null ? '满 252 个交易日才计算' : targetSharpe ? `门槛 ≥${targetSharpe}` : '无风险利率按 0'}
            </span>
          </div>
          <div className="ck-stat">
            <span className="ck-stat-label">实验进度</span>
            <span className="ck-stat-value">{validDays} / {experiment.plannedTradingDays ?? '—'}</span>
            <span className="ck-stat-note">
              {!metrics ? '指标暂不可用' : sufficient ? '已达描述统计门槛' : '交易日 · 样本不足，只报计数'}
            </span>
          </div>
        </div>
      </div>

      <div className="ck-hero-foot">
        <div className="min-w-0 text-[12px] leading-5 text-muted-foreground">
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

function DecisionRow({ decision }: { decision: PaperDecision }) {
  const fill = decision.fill
  return (
    <li className="grid gap-1.5 border-t px-4 py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] tabular-nums text-muted-foreground">{formatShortDate(decision.decidedForDate)}</span>
        <span className="text-sm font-semibold">{decision.symbolName || decision.symbolCode}</span>
        <code className="text-[11px] text-muted-foreground">{decision.symbolCode}</code>
        <Tag tone={agentActionTone(decision.action)}>{AGENT_ACTION[decision.action] ?? decision.action}</Tag>
        <Tag tone={decisionStatusTone(decision.status)}>
          {agentDecisionStatusLabel(decision.status, decision.fill != null)}
        </Tag>
        <span className="ml-auto text-[11px] text-muted-foreground">置信 {decision.conviction}</span>
      </div>
      {decision.thesis && (
        <p className="line-clamp-2 text-[13px] leading-5 text-muted-foreground">{decision.thesis}</p>
      )}
      {fill ? (
        <p className="text-[11px] tabular-nums text-muted-foreground">
          成交 {formatNumber(fill.qty)} 股 × ¥{formatPrice(fill.priceCents / 100)} · 成交额 {formatCny(fill.grossCents)} · 费用 {formatCny(fill.totalFeesCents)}
          {decision.plannedQty != null && decision.plannedQty !== fill.qty ? ` · 计划 ${formatNumber(decision.plannedQty)} 股` : ''}
        </p>
      ) : decision.statusReason ? (
        <p className="text-[11px] text-muted-foreground">未成交：{reasonLabel(decision.statusReason)}</p>
      ) : null}
    </li>
  )
}

function AgentSection({ agent }: { agent: PaperSummary['agent'] }) {
  const run = agent.latestRun
  return (
    <section id="paper-agent" className="ck-section scroll-mt-24" aria-labelledby="paper-agent-title">
      <SectionHeader
        id="paper-agent-title"
        title="投资经理的决策与执行"
        detail="每个交易日收盘后自动生成计划，次日开盘前自动下单，16:20 按官方开盘价结算；置信度是模型自评，不是胜率承诺。"
        action={
          <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/paper/agent">
            完整战绩
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Link>
        }
      />
      {!run && agent.decisions.length === 0 ? (
        <EmptyState title="还没有决策">
          投资经理还没有生成计划；每个交易日收盘后自动运行，不需要你操作。
        </EmptyState>
      ) : (
        <>
          {run && (
            <div className="ck-card ck-card-pad">
              <div className="flex flex-wrap items-center gap-2">
                <Tag tone={runStatusTone(run.status)}>{AGENT_RUN_STATUS[run.status] ?? run.status}</Tag>
                <span className="text-[12px] text-muted-foreground">
                  {formatShortDate(run.barsDate)} 收盘生成 · 计划 {formatShortDate(run.planTradeDate)} 下单 · {formatTime(run.createdAt)}
                </span>
              </div>
              {run.marketView && (
                <p className="mt-2 whitespace-pre-line text-[13px] leading-6 text-muted-foreground">{run.marketView}</p>
              )}
            </div>
          )}
          {agent.decisions.length > 0 && (
            <ul className="ck-card mt-3 overflow-hidden">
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
  const detail = sleeve
    ? `卫星 ${(sleeve.satelliteUsedBp / 100).toFixed(1)}% / ${(sleeve.satelliteCapBp / 100).toFixed(0)}% · 核心现金 ${formatCny(sleeve.coreCashCents)} · 持仓市值 ${formatCny(positionValueCents)}`
    : `现金 ${formatCny(account.cashCents)} · 持仓市值 ${formatCny(positionValueCents)} · 仓位 ${weightPct == null ? '—' : `${weightPct.toFixed(1)}%`}`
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
          投资经理还没有建仓；观望也是决策的一部分。
        </EmptyState>
      ) : (
        <div className="ck-card ck-card-pad">
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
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
                        <code className="text-[10px] text-muted-foreground">{position.symbolCode}</code>
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-left tabular-nums">
                      {formatNumber(position.totalQty)}
                      {position.frozenQty > 0 && (
                        <span className="block text-[10px] text-muted-foreground">
                          可卖 {formatNumber(position.availableQty)} · 冻结 {formatNumber(position.frozenQty)}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-left tabular-nums">¥{formatPrice(position.avgCostCents / 100)}</td>
                    <td className="px-3 py-1.5 text-left tabular-nums">
                      {position.priceCents == null ? '缺价' : `¥${formatPrice(position.priceCents / 100)}`}
                      {position.priceCents != null && (position.priceAt ? (
                        <span className="block text-[10px] text-muted-foreground">
                          行情 {formatTimeWithDate(position.priceAt)}
                        </span>
                      ) : position.stalePrice && position.priceDate ? (
                        <span className="ck-stale-tag">按 {formatShortDate(position.priceDate)}</span>
                      ) : position.priceDate ? (
                        <span className="block text-[10px] text-muted-foreground">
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
                            <span className={cn('block text-[10px]', positiveTone(position.unrealizedPct))}>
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
          <p className="mt-1.5 text-[11px] leading-5 text-muted-foreground">
            {livePricing
              ? '市值按最新价估值（盘中优先实时快照）；缺价持仓不计入市值与权重。'
              : '市值按最近收盘价估值；缺价持仓不计入市值与权重。'}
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
        detail="影子账户只自动执行规则引擎给出的候选卡，与投资经理同一行情、同一初始资金。"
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
            <span className="ck-stat-label">投资经理相对基线</span>
            <span className={cn('ck-stat-value', positiveTone(deltaBp))}>{formatBpPct(deltaBp)}</span>
            <span className="ck-stat-note">累计收益差</span>
          </div>
        </div>
        <p className="mt-3 text-[11px] leading-5 text-muted-foreground">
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
        <p className="flex flex-wrap items-center gap-1.5 text-[13px]">
          <b className="font-medium">{order.symbolName || order.symbolCode}</b>
          <Tag tone={order.side === 'buy' ? 'accent' : 'neutral'}>{order.side === 'buy' ? '买入' : '卖出'}</Tag>
          <span className="text-muted-foreground">{formatNumber(order.qty)} 股</span>
        </p>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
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
        <p className="flex flex-wrap items-center gap-1.5 text-[13px]">
          <b className="font-medium">{fill.symbolName || fill.symbolCode}</b>
          <Tag tone={fill.side === 'buy' ? 'accent' : 'neutral'}>{fill.side === 'buy' ? '买入' : '卖出'}</Tag>
          <span className="text-muted-foreground">{formatNumber(fill.qty)} 股</span>
        </p>
        <p className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
          <span>{formatShortDate(fill.tradeDate)}</span>
          <span>成交价 ¥{formatPrice(fill.priceCents / 100)}</span>
          <span>成交额 {formatCny(grossCents)}</span>
          <span>费用 {formatCny(fill.totalFeesCents)}</span>
        </p>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {fill.side === 'buy'
            ? `含费成本 ¥${formatPrice(perShare)}/股`
            : `净入 ${formatCny(netCents)} · 净价 ¥${formatPrice(perShare)}/股`}
        </p>
      </div>
      <Tag tone={fill.priceBasis === 'official_daily_open' ? 'ok' : 'warning'}>
        {fill.priceBasis === 'official_daily_open' ? '官方开盘' : '人工价'}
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
        <h3 className="text-sm font-semibold">
          委托{orders.openCount ? ` · ${orders.openCount} 笔在途` : ''}
        </h3>
        <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
          计划在目标交易日开盘前自动下单，16:20 按官方开盘价结算，不需要人工确认；列表最多 8 笔，在途优先。
        </p>
        {orders.recent.length === 0 ? (
          <EmptyState title="还没有委托">投资经理生成买入或卖出计划后会出现在这里。</EmptyState>
        ) : (
          <>
            <ul className="ck-card mt-2 overflow-hidden">{orderTop.map((order) => <OrderRow order={order} key={order.id} />)}</ul>
            {orderRest.length > 0 && (
              <Disclosure className="mt-2" title={`另外 ${orderRest.length} 笔委托`} hint="更早的批次">
                <ul className="divide-y overflow-hidden rounded-lg border bg-card">
                  {orderRest.map((order) => <OrderRow order={order} key={order.id} />)}
                </ul>
              </Disclosure>
            )}
          </>
        )}
      </div>
      <div>
        <h3 className="text-sm font-semibold">成交</h3>
        <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
          16:20 按官方日线开盘价结算成交；成交额 = 价 × 股数，含费成本另计。列表最多 8 笔。
        </p>
        {fills.recent.length === 0 ? (
          <EmptyState title="还没有成交">委托在 16:20 结算成交后才会出现在这里。</EmptyState>
        ) : (
          <>
            <ul className="ck-card mt-2 overflow-hidden">{fillTop.map((fill) => <FillRow fill={fill} key={fill.id} />)}</ul>
            {fillRest.length > 0 && (
              <Disclosure className="mt-2" title={`另外 ${fillRest.length} 笔成交`} hint="更早的批次">
                <ul className="divide-y overflow-hidden rounded-lg border bg-card">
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
      <p className="text-[12px] text-muted-foreground">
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
        <div className="ck-stat">
          <span className="ck-stat-label">执行率</span>
          <span className="ck-stat-value">{formatBpPct(metrics.execution.executionRateBp, false)}</span>
          <span className="ck-stat-note">{metrics.execution.filledCards} / {metrics.execution.triggeredCards} 张触发卡成交</span>
        </div>
        <div className="ck-stat">
          <span className="ck-stat-label">等权宇宙</span>
          <span className="ck-stat-value">
            {metrics.equalWeightUniverse.returnBp == null ? '—' : formatBpPct(metrics.equalWeightUniverse.returnBp)}
          </span>
          <span className="ck-stat-note">{metrics.equalWeightUniverse.symbols} 只 · 估算口径</span>
        </div>
      </div>
      {metrics.execution.deviations.length > 0 && (
        <p className="mt-2 text-[11px] leading-5 text-muted-foreground">
          执行偏离：{metrics.execution.deviations.map((d) => `${reasonLabel(d.reason)} ${d.count}`).join(' · ')}
        </p>
      )}
      {metrics.equalWeightUniverse.note && (
        <p className="mt-2 text-[11px] leading-5 text-muted-foreground">{metrics.equalWeightUniverse.note}</p>
      )}
      {metrics.notes.length > 0 && (
        <ul className="mt-2 space-y-1 text-[11px] leading-5 text-muted-foreground">
          {metrics.notes.map((note) => <li key={note}>· {note}</li>)}
        </ul>
      )}
      <p className="mt-2 text-[11px] leading-5 text-muted-foreground">{metrics.sample.rules}</p>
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
    reconIssues.push({ label: '投资经理账户', status: reconciliation.user.status })
  }
  if (reconciliation.shadow && reconciliation.shadow.status !== 'pass') {
    reconIssues.push({ label: '影子账户', status: reconciliation.shadow.status })
  }
  const gateFlags: string[] = []
  if (summary.gates) {
    if (summary.gates.l1.decision !== 'pass') gateFlags.push(`一 ${gateDecisionLabel(summary.gates.l1.decision)}`)
    if (summary.gates.l2.decision !== 'pass') gateFlags.push(`二 ${gateDecisionLabel(summary.gates.l2.decision)}`)
  }
  const hint = [
    reconIssues.length
      ? `对账：${reconIssues.map((item) => `${item.label} ${RECON_STATUS[item.status] ?? item.status}`).join(' · ')}`
      : '',
    gateFlags.length ? `阶段门：${gateFlags.join(' · ')}` : '',
  ].filter(Boolean).join(' · ') || '委托 · 成交 · 风险 · 对账 · 复盘 · 阶段门 · 谱系'
  return (
    <section className="ck-section" aria-label="实验台账">
      <Disclosure title="实验台账" hint={hint} headingLevel={2} keepMounted={false}>
        <div className="grid gap-4">
          <LedgerBlock orders={summary.orders} fills={summary.fills} />

          <div className="grid gap-3 lg:grid-cols-2">
            <div>
              <h3 className="text-sm font-semibold">风险状态</h3>
              <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
                投资经理账户停牌或数据失败时，新决策不会成交；影子账户的风控只影响它自己的自动执行。
              </p>
              <div className="mt-2 grid gap-3 rounded-lg border p-3">
                {accounts.map((account) => (
                  <div className="flex items-start justify-between gap-3" key={account.id}>
                    <div>
                      <p className="text-[13px] font-medium">
                        {account.kind === 'user' ? '投资经理账户' : '规则基线账户'}
                      </p>
                      <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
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
              <h3 className="text-sm font-semibold">对账</h3>
              <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">现金、持仓、净值三者必须一致；不平衡会阻止进入下一阶段。</p>
              {!reconciliation.user && !reconciliation.shadow ? (
                <EmptyState title="尚无对账记录">每日收盘结算后写入；缺价时保留挂起状态。</EmptyState>
              ) : (
                <div className="mt-2 grid gap-3 rounded-lg border p-3">
                  {[
                    ['投资经理账户', reconciliation.user],
                    ['规则基线账户', reconciliation.shadow],
                  ].map(([label, record]) => {
                    const row = record as PaperSummary['reconciliation']['user']
                    return (
                      <div className="flex items-start justify-between gap-3" key={label as string}>
                        <div>
                          <p className="text-[13px] font-medium">{label as string}</p>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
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
            <h3 className="text-sm font-semibold">复盘</h3>
            <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">先看事实与偏离，再解释；没有样本就不下有效性结论。</p>
            {!reviews.daily && !reviews.weekly ? (
              <EmptyState title="还没有复盘">
                每个交易日收盘后生成当日复盘，周六生成周复盘。没有复盘时不补写故事。
              </EmptyState>
            ) : (
              <div className="mt-2 grid gap-3 lg:grid-cols-2">
                {[reviews.daily, reviews.weekly].filter(Boolean).map((review) => {
                  const item = review as NonNullable<typeof reviews.daily>
                  return (
                    <article className="rounded-lg border p-3" key={item.id}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="text-sm font-semibold">{item.kind === 'daily' ? '本日复盘' : '本周复盘'}</h4>
                        <Tag tone="neutral">{formatShortDate(item.periodStart)}–{formatShortDate(item.periodEnd)}</Tag>
                      </div>
                      <p className="mt-2 whitespace-pre-line text-[12px] leading-6 text-muted-foreground">
                        {item.narrative || '本期只记录事实，没有生成叙述。'}
                      </p>
                      <div className="ck-stat-line">
                        <div className="ck-stat">
                          <span className="ck-stat-label">投资经理净值</span>
                          <span className="ck-stat-value">{item.actualNavCents == null ? '—' : formatCny(item.actualNavCents)}</span>
                        </div>
                        <div className="ck-stat">
                          <span className="ck-stat-label">影子净值</span>
                          <span className="ck-stat-value">{item.shadowNavCents == null ? '—' : formatCny(item.shadowNavCents)}</span>
                        </div>
                        <div className="ck-stat">
                          <span className="ck-stat-label">执行率</span>
                          <span className="ck-stat-value">{formatBpPct(item.executionRateBp, false)}</span>
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </div>

          <Disclosure
            title="阶段门"
            hint={summary.gates
              ? `一 ${gateDecisionLabel(summary.gates.l1.decision)} · 二 ${gateDecisionLabel(summary.gates.l2.decision)}`
              : '等待指标'}
            headingLevel={3}
            keepMounted={false}
          >
            {summary.gates ? (
              <div className="grid gap-3 lg:grid-cols-2">
                <GateBlock report={summary.gates.l1} />
                <GateBlock report={summary.gates.l2} />
              </div>
            ) : (
              <p className="text-[12px] text-muted-foreground">
                {summary.gatesError || '阶段门尚未计算。'}
              </p>
            )}
          </Disclosure>

          <Disclosure title="指标明细" hint="年化 · 费用 · 执行率 · 等权宇宙 · 统计口径" headingLevel={3} keepMounted={false}>
            <MetricsDetail summary={summary} />
          </Disclosure>

          <Disclosure
            title="实验谱系"
            hint={`${summary.history.length} 个版本 · 当前重置 ${experiment.resetCount} 次`}
            headingLevel={3}
            keepMounted={false}
          >
            <ol className="grid gap-2">
              {summary.history.map((item) => (
                <li className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2" key={item.id}>
                  <span className="flex min-w-0 items-center gap-2 text-[12px]">
                    <CircleDashed className="size-3.5 flex-none text-muted-foreground" aria-hidden="true" />
                    <b className="truncate font-medium">{item.name}</b>
                    <span className="text-muted-foreground">{EXPERIMENT_STATUS[item.status] ?? item.status}</span>
                  </span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {item.validDays} 日 · {formatShortDate(dateShanghai(item.createdAt))}
                    {item.endedAt ? ` → ${formatShortDate(dateShanghai(item.endedAt))}` : ''}
                  </span>
                </li>
              ))}
            </ol>
            <p className="mt-2 flex items-center gap-1 text-[11px] text-muted-foreground">
              旧实验只读保留，不能借重置改规则。
              <ArrowRight className="size-3" aria-hidden="true" />
              新实验沿用协议与基准，本金可在重置时调整。
            </p>
          </Disclosure>

          {experiment.status === 'active' && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
              <p className="text-[11px] leading-5 text-muted-foreground">暂停只会停止生成新决策，已有持仓与净值保留。</p>
              <PaperActions
                experimentId={experiment.id}
                status={experiment.status}
                initialCashCents={experiment.initialCashCents}
                policyVersion={experiment.policyVersion}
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
      ?? (user.risk.dataQuality === 'fail'
        ? user.risk.missingPriceSince ? `缺价自 ${formatShortDate(user.risk.missingPriceSince)}` : '数据质量失败'
        : null)
    : null

  return (
    <div className="grid gap-1">
      {(summary.metricsError || summary.gatesError) && (
        <div className="ck-error-banner">
          {summary.metricsError ? `指标暂不可用：${summary.metricsError}` : `阶段门暂不可用：${summary.gatesError}`}
        </div>
      )}

      {experiment.status !== 'active' && (
        <div className="ck-card ck-card-pad mb-2 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold">
              实验{EXPERIMENT_STATUS[experiment.status] ?? experiment.status} · 投资经理暂停生成决策
            </p>
            <p className="mt-0.5 text-[12px] leading-5 text-muted-foreground">
              {experiment.pauseReason || '恢复实验后才会继续生成并执行决策。'}
            </p>
          </div>
          <PaperActions
            experimentId={experiment.id}
            status={experiment.status}
            initialCashCents={experiment.initialCashCents}
            policyVersion={experiment.policyVersion}
            latestPolicyVersion={summary.latestPolicyVersion}
            onChanged={onChanged}
          />
        </div>
      )}

      {userBlocked && (
        <div className="ck-error-banner">
          投资经理账户风控停牌{blockedReason ? `：${blockedReason}` : ''}。停牌解除前，新决策不会成交。
        </div>
      )}

      <Scorecard summary={summary} experiment={experiment} />

      {user && <PositionsSection account={user} sleeve={summary.sleeve} livePricing={livePricing} />}

      <section className="ck-section" aria-labelledby="paper-nav-title">
        <SectionHeader
          id="paper-nav-title"
          title="净值走势"
          detail="投资经理净值与上证指数（按初始资金折算）同期对比；悬停或聚焦图表查看逐日明细。"
        />
        <div className="ck-card ck-card-pad">
          <NavChart
            series={summary.nav.series}
            benchmarkName={BENCHMARK_LABEL[summary.metrics?.benchmark.code ?? experiment.benchmarkCode]
              ?? (summary.metrics?.benchmark.code ?? experiment.benchmarkCode)}
          />
        </div>
      </section>

      <AgentSection agent={summary.agent} />

      <BaselineSection summary={summary} />

      <ExperimentLedger summary={summary} experiment={experiment} onChanged={onChanged} />
    </div>
  )
}
