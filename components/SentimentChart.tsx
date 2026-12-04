import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { CATEGORY_LABELS } from '@/lib/constants'
import {
  SENTIMENT_COLORS,
  SENTIMENT_LABELS,
  summarizeOverallSentiment,
  type SentimentBreakdownRow,
} from '@/lib/sentiment'
import EmptyData from '@/components/EmptyData'
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'

const CHART_CONFIG = {
  positive: { label: SENTIMENT_LABELS.positive, color: SENTIMENT_COLORS.positive },
  negative: { label: SENTIMENT_LABELS.negative, color: SENTIMENT_COLORS.negative },
  neutral: { label: SENTIMENT_LABELS.neutral, color: SENTIMENT_COLORS.neutral },
  mixed: { label: SENTIMENT_LABELS.mixed, color: SENTIMENT_COLORS.mixed },
} satisfies ChartConfig

interface CategoryTickProps {
  x?: number
  y?: number
  payload?: { value?: string }
  totals: Record<string, number>
}

/** 两行刻度：分类名 + 样本量，避免另加标签在零高度堆叠段上漏渲染。 */
function CategoryTick({ x, y, payload, totals }: CategoryTickProps) {
  const name = payload?.value ?? ''
  return (
    <g transform={`translate(${x ?? 0},${y ?? 0})`}>
      <text textAnchor="middle" fontSize={11} fill="var(--muted-foreground)">
        <tspan x={0} dy={12}>{name}</tspan>
        <tspan x={0} dy={12} fontSize={9} opacity={0.75}>{totals[name] ?? 0} 条</tspan>
      </text>
    </g>
  )
}

interface SentimentChartProps {
  data: SentimentBreakdownRow[]
  /** 样本说明（如「近 24 小时全部 ≥3 分信号」） */
  sampleNote?: string
}

/** 分类情绪分布（堆叠柱），只含 ≥3 分信号。 */
export default function SentimentChart({ data, sampleNote }: SentimentChartProps) {
  if (!data || data.length === 0) {
    return <EmptyData message="当前范围内暂无 ≥3 分信号" className="h-[220px]" />
  }

  const chartData = data.map((d) => ({
    name: CATEGORY_LABELS[d.category] || d.category,
    positive: d.positive,
    negative: d.negative,
    neutral: d.neutral,
    mixed: d.mixed,
    total: d.positive + d.negative + d.neutral + d.mixed,
  }))

  const {
    label: overallLabel,
    positivePct,
    negativePct,
    neutralPct,
    mixedPct,
    total,
  } = summarizeOverallSentiment(data)

  const note = sampleNote ?? `近 24 小时全部 ≥3 分信号（共 ${total} 条）`
  const totals: Record<string, number> = {}
  for (const d of chartData) totals[d.name] = d.total

  return (
    <div>
      <ChartContainer
        config={CHART_CONFIG}
        role="group"
        aria-label={`分类情绪分布：整体${overallLabel}`}
        className="aspect-auto h-[220px] w-full"
      >
        <BarChart data={chartData} margin={{ top: 4, right: 8, left: 8, bottom: 4 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
          <XAxis
            dataKey="name"
            tick={<CategoryTick totals={totals} />}
            interval={0}
            height={40}
            axisLine={false}
            tickLine={false}
          />
          <YAxis
            tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
            axisLine={false}
            tickLine={false}
            allowDecimals={false}
            width={28}
          />
          <ChartTooltip
            cursor={{ fill: 'var(--muted)', fillOpacity: 0.3 }}
            content={
              <ChartTooltipContent
                className="ck-chart-tooltip"
                indicator="dot"
                hideZero
                formatter={(value, name) => [`${value} 条`, name]}
              />
            }
          />
          <ChartLegend content={<ChartLegendContent className="text-[11px]" />} />
          <Bar dataKey="positive" stackId="sent" fill="var(--color-positive)" name={SENTIMENT_LABELS.positive} />
          <Bar dataKey="negative" stackId="sent" fill="var(--color-negative)" name={SENTIMENT_LABELS.negative} />
          <Bar dataKey="neutral" stackId="sent" fill="var(--color-neutral)" name={SENTIMENT_LABELS.neutral} />
          <Bar dataKey="mixed" stackId="sent" fill="var(--color-mixed)" name={SENTIMENT_LABELS.mixed} />
        </BarChart>
      </ChartContainer>

      <p className="text-[10px] sm:text-[11px] text-muted-foreground mt-1">
        整体情绪：{overallLabel}（看多 {positivePct}% · 看空 {negativePct}% · 中性 {neutralPct}% · 混合 {mixedPct}%）· {note}
      </p>

      <ul className="sr-only">
        {data.map((d) => (
          <li key={d.category}>
            {CATEGORY_LABELS[d.category] || d.category}：共 {d.positive + d.negative + d.neutral + d.mixed} 条，
            看多 {d.positive}、看空 {d.negative}、中性 {d.neutral}、混合 {d.mixed}
          </li>
        ))}
      </ul>
    </div>
  )
}
