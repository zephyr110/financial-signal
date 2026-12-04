import { useState } from 'react'
import { Bar, BarChart, CartesianGrid, Cell, LabelList, XAxis, YAxis } from 'recharts'
import { track } from '@/lib/track'
import { SENTIMENT_COLORS, SENTIMENT_LABELS } from '@/lib/sentiment'
import EmptyData from '@/components/EmptyData'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'

const SENTIMENT_TONE = {
  positive: { label: SENTIMENT_LABELS.positive, color: SENTIMENT_COLORS.positive },
  negative: { label: SENTIMENT_LABELS.negative, color: SENTIMENT_COLORS.negative },
  neutral: { label: SENTIMENT_LABELS.neutral, color: SENTIMENT_COLORS.neutral },
} as const

type SentimentTone = keyof typeof SENTIMENT_TONE

interface IndustryBarRow {
  industry?: string
  signalCount?: number
  avgScore?: number
  positive?: number
  negative?: number
}

function toneOf(row: IndustryBarRow): SentimentTone {
  const positive = Number(row.positive) || 0
  const negative = Number(row.negative) || 0
  if (positive > negative) return 'positive'
  if (negative > positive) return 'negative'
  return 'neutral'
}

interface IndustryBarChartProps {
  data: any[]
  /** 空态文案；关注行业筛选后不能再说「全市场没有信号」 */
  emptyMessage?: string
  /** 点击行业柱回调（用于切换行业关注） */
  onIndustryClick?: (industry: string) => void
}

const CHART_CONFIG = {
  count: { label: '信号数', color: 'var(--chart-4)' },
} satisfies ChartConfig

/** 柱长才是信号数，柱色只标注主要情绪；点击柱条切换关注。 */
export default function IndustryBarChart({ data, emptyMessage, onIndustryClick }: IndustryBarChartProps) {
  const [hoverIndex, setHoverIndex] = useState(-1)

  if (!data || data.length === 0) {
    return (
      <EmptyData
        message={emptyMessage ?? '近 24 小时暂无 ≥3 分行业信号'}
        className="h-[200px]"
      />
    )
  }

  const chartData = data.slice(0, 8).map((d: IndustryBarRow) => {
    const fullName = d.industry || '未知'
    const tone = toneOf(d)
    return {
      name: fullName.slice(0, 7) + (fullName.length > 7 ? '…' : ''),
      fullName,
      count: Number(d.signalCount) || 0,
      avgScore: Number(d.avgScore) || 0,
      positive: Number(d.positive) || 0,
      negative: Number(d.negative) || 0,
      tone,
      fill: SENTIMENT_TONE[tone].color,
    }
  })

  const handleClick = (entry: any) => {
    if (entry?.fullName && onIndustryClick) {
      track('industry_drill', { industry: entry.fullName })
      onIndustryClick(entry.fullName)
    }
  }

  return (
    <div>
      <ChartContainer
        config={CHART_CONFIG}
        role="group"
        aria-label="行业信号分布：柱长表示信号数，柱色表示主要情绪"
        className="aspect-auto w-full"
        style={{ height: Math.max(200, chartData.length * 36) }}
      >
        <BarChart
          data={chartData}
          layout="vertical"
          margin={{ top: 4, right: 24, left: 4, bottom: 4 }}
          onMouseLeave={() => setHoverIndex(-1)}
        >
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" horizontal={false} />
          <XAxis
            type="number"
            tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
            axisLine={false}
            tickLine={false}
            allowDecimals={false}
          />
          <YAxis
            type="category"
            dataKey="name"
            tick={{ fontSize: 11, fill: 'var(--foreground)' }}
            axisLine={false}
            tickLine={false}
            width={72}
          />
          <ChartTooltip
            cursor={{ fill: 'var(--muted)', fillOpacity: 0.3 }}
            content={
              <ChartTooltipContent
                className="ck-chart-tooltip"
                indicator="line"
                labelFormatter={(_label, payload) =>
                  String((payload[0]?.payload as { fullName?: string } | undefined)?.fullName ?? '')
                }
                formatter={(value, _name, item) => {
                  const row = item.payload as (IndustryBarRow & { tone?: SentimentTone }) | undefined
                  const tone = SENTIMENT_TONE[row?.tone ?? 'neutral']
                  const detail = row?.avgScore
                    ? `${tone.label} · 均分 ${row.avgScore} · 看多 ${row.positive ?? 0} / 看空 ${row.negative ?? 0}`
                    : tone.label
                  return [`${value} 条`, detail]
                }}
              />
            }
          />
          <Bar
            dataKey="count"
            radius={[0, 4, 4, 0]}
            maxBarSize={20}
            cursor={onIndustryClick ? 'pointer' : undefined}
            onClick={(entry: any) => handleClick(entry)}
            onMouseEnter={(_: unknown, i: number) => setHoverIndex(i)}
          >
            {chartData.map((entry, i) => {
              const isHovered = hoverIndex === i
              return (
                <Cell
                  key={entry.fullName}
                  fill={entry.fill}
                  fillOpacity={hoverIndex === -1 || isHovered ? 1 : 0.4}
                />
              )
            })}
            <LabelList
              dataKey="count"
              position="right"
              style={{ fontSize: 10, fill: 'var(--muted-foreground)' }}
            />
          </Bar>
        </BarChart>
      </ChartContainer>

      <div className="flex items-center justify-between flex-wrap gap-1 mt-1">
        <div className="flex items-center gap-2 text-[10px] sm:text-[11px] text-muted-foreground">
          {Object.entries(SENTIMENT_TONE).map(([tone, meta]) => (
            <span key={tone} className="inline-flex items-center gap-1">
              <span className="w-3 h-2 rounded-sm" style={{ backgroundColor: meta.color }} aria-hidden="true" />
              {meta.label}
            </span>
          ))}
          <span className="text-muted-foreground/70">柱长 = 信号数</span>
        </div>
        {onIndustryClick && (
          <span className="text-[10px] text-muted-foreground">点击柱条切换关注</span>
        )}
      </div>
      {data.length > 8 && (
        <p className="text-[10px] sm:text-[11px] text-muted-foreground mt-1">
          共 {data.length} 个行业有 ≥3 分信号，图中显示前 8 个
        </p>
      )}

      <ul className="sr-only">
        {chartData.map((entry) => (
          <li key={entry.fullName}>
            {entry.fullName}：{entry.count} 条信号，{SENTIMENT_TONE[entry.tone].label}，均分 {entry.avgScore}
          </li>
        ))}
      </ul>
    </div>
  )
}
