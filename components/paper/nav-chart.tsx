import { useState } from 'react'
import { CartesianGrid, Line, LineChart, ReferenceLine, XAxis, YAxis } from 'recharts'
import { formatBpPct, formatCny, formatShortDate } from '@/lib/cockpit/format'
import { niceTicks } from '@/lib/chart-utils'
import type { PaperSummary } from '@/lib/paper/summary'
import { ChartContainer, ChartTooltip, type ChartConfig } from '@/components/ui/chart'
import { cn } from '@/lib/utils'
import { positiveTone } from './labels'

/**
 * 净值走势：投资顾问、规则基线（影子账户）与上证指数折算三条资金曲线，同一纵轴直接可比。
 * 区间筛选改变展示窗口，不改变口径；悬停、方向键或读屏查看逐日明细。
 */

type NavPoint = PaperSummary['nav']['series'][number]

const RANGES = [
  { key: 'all', label: '全部' },
  { key: 120, label: '近120个交易日' },
  { key: 60, label: '近60个交易日' },
  { key: 20, label: '近20个交易日' },
] as const

type RangeKey = (typeof RANGES)[number]['key']

function indexLabel(cents: number): string {
  return (cents / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

const CHART_CONFIG = {
  agent: { label: '投资顾问净值', color: 'var(--chart-1)' },
  shadow: { label: '规则基线', color: 'var(--chart-5)' },
  bench: { label: '上证指数折算', color: 'var(--chart-4)' },
} satisfies ChartConfig

export function NavChart({
  series,
  shadowSeries = [],
  benchmarkName,
}: {
  series: PaperSummary['nav']['series']
  shadowSeries?: PaperSummary['nav']['shadowSeries']
  benchmarkName: string
}) {
  const [range, setRange] = useState<RangeKey>('all')

  const usable = series.filter((point) => point.totalEquityCents > 0)
  const points: NavPoint[] = range === 'all' ? usable : usable.slice(-range)
  if (points.length < 2) {
    return (
      <div className="flex h-12 items-center justify-center rounded-control border border-dashed text-caption text-muted-foreground">
        净值点不足两个，先等几个交易日
      </div>
    )
  }

  const baseCents = points[0].totalEquityCents
  const benchBase = points.find((point) => point.benchmarkCloseCents != null)?.benchmarkCloseCents ?? null
  const agentFinal = points[points.length - 1].totalEquityCents
  const agentFinalPct = (agentFinal / baseCents - 1) * 100

  // 规则基线同为资金账户，按窗口起点（主账户首日）折算，而不是取窗口内首个影子值，
  // 否则影子晚一天开始或某天缺席时，区间累计会被错位一天。
  const shadowPoints = shadowSeries.filter((point) => point.totalEquityCents > 0)
  const shadowByDate = new Map(shadowPoints.map((point) => [point.tradeDate, point.totalEquityCents]))
  const baseDate = points[0].tradeDate
  const shadowBase = (() => {
    let prior: number | null = null
    for (const point of shadowPoints) {
      if (point.tradeDate === baseDate) return point.totalEquityCents
      if (point.tradeDate < baseDate) prior = point.totalEquityCents
      else break
    }
    if (prior != null) return prior
    return points.map((point) => shadowByDate.get(point.tradeDate)).find((value) => value != null) ?? null
  })()

  const rows = points.map((point) => {
    const bench =
      point.benchmarkCloseCents != null && benchBase
        ? (baseCents * point.benchmarkCloseCents) / benchBase
        : null
    const shadowRaw = shadowByDate.get(point.tradeDate) ?? null
    const shadow = shadowRaw != null && shadowBase ? (baseCents * shadowRaw) / shadowBase : null
    const agentCumPct = (point.totalEquityCents / baseCents - 1) * 100
    const benchCumPct = bench == null ? null : (bench / baseCents - 1) * 100
    return {
      tradeDate: point.tradeDate,
      label: formatShortDate(point.tradeDate),
      agent: point.totalEquityCents,
      shadow,
      bench,
      dailyReturnBp: point.dailyReturnBp,
      benchmarkCloseCents: point.benchmarkCloseCents,
      agentCumPct,
      shadowCumPct: shadow == null ? null : (shadow / baseCents - 1) * 100,
      benchCumPct,
      excessPct: benchCumPct == null ? null : agentCumPct - benchCumPct,
    }
  })

  const benchValues = rows
    .map((row) => row.bench)
    .filter((value): value is number => value != null)
  const benchFinal = benchValues.length ? benchValues[benchValues.length - 1] : null
  const benchFinalPct = benchFinal == null ? null : (benchFinal / baseCents - 1) * 100
  const shadowValues = rows
    .map((row) => row.shadow)
    .filter((value): value is number => value != null)
  const shadowFinal = shadowValues.length ? shadowValues[shadowValues.length - 1] : null
  const shadowFinalPct = shadowFinal == null ? null : (shadowFinal / baseCents - 1) * 100

  const domainValues = [...rows.map((row) => row.agent), ...shadowValues, ...benchValues, baseCents]
  const rawMin = Math.min(...domainValues)
  const rawMax = Math.max(...domainValues)
  const pad = (rawMax - rawMin) * 0.08 || rawMax * 0.001 || 1
  const lo = rawMin - pad
  const hi = rawMax + pad
  const yTicks = niceTicks(lo, hi, 4)

  const chartConfig = {
    ...CHART_CONFIG,
    bench: { label: `${benchmarkName}折算`, color: CHART_CONFIG.bench.color },
  } satisfies ChartConfig

  return (
    <div>
      <div className="ck-chart-legend">
        <span className="ck-chart-legend-item">
          <span
            className="ck-chart-swatch"
            style={{ backgroundColor: CHART_CONFIG.agent.color }}
            aria-hidden="true"
          />
          投资顾问净值
          <span className="tabular-nums text-foreground">{formatCny(agentFinal)}</span>
          <span className={cn('tabular-nums', positiveTone(agentFinalPct))}>
            {formatBpPct(agentFinalPct * 100)}
          </span>
        </span>
        <span className="ck-chart-legend-item">
          <span
            className="ck-chart-swatch"
            style={{ backgroundColor: CHART_CONFIG.shadow.color }}
            aria-hidden="true"
          />
          规则基线
          <span className="tabular-nums text-foreground">
            {shadowFinal == null ? '—' : formatCny(shadowFinal)}
          </span>
          <span className="tabular-nums">
            {formatBpPct(shadowFinalPct == null ? null : shadowFinalPct * 100)}
          </span>
        </span>
        <span className="ck-chart-legend-item">
          <span
            className="ck-chart-swatch"
            style={{ backgroundColor: CHART_CONFIG.bench.color }}
            aria-hidden="true"
          />
          {benchmarkName}折算
          <span className="tabular-nums text-foreground">
            {benchFinal == null ? '—' : formatCny(benchFinal)}
          </span>
          <span className="tabular-nums">
            {formatBpPct(benchFinalPct == null ? null : benchFinalPct * 100)}
          </span>
        </span>
        <div className="ck-chart-ranges" role="group" aria-label="时间范围">
          {RANGES.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-pressed={range === item.key}
              onClick={() => setRange(item.key)}
              className="ck-chart-range"
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <ChartContainer
        config={chartConfig}
        role="group"
        aria-label={`净值走势：投资顾问 ${formatCny(agentFinal)}（${formatBpPct(agentFinalPct * 100)}），规则基线 ${shadowFinal == null ? '暂无净值' : `${formatCny(shadowFinal)}（${formatBpPct(shadowFinalPct == null ? null : shadowFinalPct * 100)}）`}，${benchmarkName}按区间起点折算 ${benchFinal == null ? '暂不可用' : `${formatCny(benchFinal)}（${formatBpPct(benchFinalPct == null ? null : benchFinalPct * 100)}）`}。`}
        className="aspect-auto mt-2 h-[240px] w-full"
      >
        <LineChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
            axisLine={false}
            tickLine={false}
            tickMargin={8}
            minTickGap={32}
            interval="preserveStartEnd"
          />
          <YAxis
            width={64}
            tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
            tickFormatter={(value: number) => formatCny(value, true)}
            ticks={yTicks}
            domain={[lo, hi]}
            axisLine={false}
            tickLine={false}
            tickMargin={4}
          />
          <ReferenceLine
            y={baseCents}
            stroke="var(--border)"
            strokeDasharray="3 3"
            label={{ value: '区间起点', position: 'insideTopRight', fill: 'var(--muted-foreground)', fontSize: 11 }}
          />
          <ChartTooltip
            cursor={{ stroke: 'var(--border)', strokeDasharray: '2 2' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null
              const row = payload[0]?.payload as (typeof rows)[number] | undefined
              if (!row) return null
              return (
                <div className="ck-chart-tooltip w-52 p-2.5">
                  <p className="mb-1.5 font-medium tabular-nums">{row.tradeDate}</p>
                  <dl className="grid gap-1">
                    <div className="flex items-center justify-between gap-3">
                      <dt className="inline-flex items-center gap-1.5 text-muted-foreground">
                        <span
                          className="inline-block size-1.5 rounded-full"
                          style={{ backgroundColor: CHART_CONFIG.agent.color }}
                          aria-hidden="true"
                        />
                        投资顾问净值
                      </dt>
                      <dd className="tabular-nums">{formatCny(row.agent)}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted-foreground">该日收益</dt>
                      <dd className={cn('tabular-nums', positiveTone(row.dailyReturnBp))}>
                        {formatBpPct(row.dailyReturnBp)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted-foreground">累计收益</dt>
                      <dd className={cn('tabular-nums', positiveTone(row.agentCumPct))}>
                        {formatBpPct(row.agentCumPct * 100)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="inline-flex items-center gap-1.5 text-muted-foreground">
                        <span
                          className="inline-block size-1.5 rounded-full"
                          style={{ backgroundColor: CHART_CONFIG.shadow.color }}
                          aria-hidden="true"
                        />
                        规则基线
                      </dt>
                      <dd className="tabular-nums">
                        {row.shadow == null ? '—' : formatCny(row.shadow)}
                        {row.shadowCumPct != null && (
                          <span className="ml-1 text-muted-foreground">
                            {formatBpPct(row.shadowCumPct * 100)}
                          </span>
                        )}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="inline-flex items-center gap-1.5 text-muted-foreground">
                        <span
                          className="inline-block size-1.5 rounded-full"
                          style={{ backgroundColor: CHART_CONFIG.bench.color }}
                          aria-hidden="true"
                        />
                        {benchmarkName}折算
                      </dt>
                      <dd className="tabular-nums">{row.bench == null ? '—' : formatCny(row.bench)}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted-foreground">{benchmarkName}收盘</dt>
                      <dd className="tabular-nums">
                        {row.benchmarkCloseCents == null ? '—' : indexLabel(row.benchmarkCloseCents)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted-foreground">基准累计</dt>
                      <dd className="tabular-nums">
                        {formatBpPct(row.benchCumPct == null ? null : row.benchCumPct * 100)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-muted-foreground">超额</dt>
                      <dd className={cn('tabular-nums', positiveTone(row.excessPct))}>
                        {formatBpPct(row.excessPct == null ? null : row.excessPct * 100)}
                      </dd>
                    </div>
                  </dl>
                </div>
              )
            }}
          />
          <Line
            type="linear"
            dataKey="bench"
            name={`${benchmarkName}折算`}
            stroke="var(--color-bench)"
            strokeWidth={2}
            dot={false}
            activeDot={{ r: 3.5, stroke: 'var(--card)', strokeWidth: 1.5 }}
            isAnimationActive={false}
            connectNulls={false}
          />
          <Line
            type="linear"
            dataKey="shadow"
            name="规则基线"
            stroke="var(--color-shadow)"
            strokeWidth={2}
            dot={false}
            activeDot={{ r: 3.5, stroke: 'var(--card)', strokeWidth: 1.5 }}
            isAnimationActive={false}
            connectNulls={false}
          />
          <Line
            type="linear"
            dataKey="agent"
            name="投资顾问净值"
            stroke="var(--color-agent)"
            strokeWidth={2}
            dot={false}
            activeDot={{ r: 3.5, stroke: 'var(--card)', strokeWidth: 1.5 }}
            isAnimationActive={false}
          />
        </LineChart>
      </ChartContainer>

      <table className="sr-only">
        <caption>净值走势逐日明细</caption>
        <thead>
          <tr>
            <th scope="col">日期</th>
            <th scope="col">投资顾问净值</th>
            <th scope="col">规则基线</th>
            <th scope="col">{benchmarkName}折算</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.tradeDate}>
              <th scope="row">{row.tradeDate}</th>
              <td>{formatCny(row.agent)}</td>
              <td>{row.shadow == null ? '—' : formatCny(row.shadow)}</td>
              <td>{row.bench == null ? '—' : formatCny(row.bench)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
