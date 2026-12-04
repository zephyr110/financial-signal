import { Bar, BarChart, CartesianGrid, Cell, XAxis, YAxis } from 'recharts'
import EmptyData from '@/components/EmptyData'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'

interface CompanyHeatmapItem {
  company: string
  signalCount: number
  avgScore: number
}

interface CompanyHeatmapProps {
  data: CompanyHeatmapItem[]
}

const CHART_CONFIG = {
  signalCount: { label: '提及', color: 'var(--ck-up)' },
} satisfies ChartConfig

/** Top 10 被提及公司；柱色由平均信号强度决定（单色序数，深浅随主题）。 */
export default function CompanyHeatmap({ data }: CompanyHeatmapProps) {
  if (!data || data.length === 0) {
    return <EmptyData className="h-[200px]" />
  }

  const chartData = data.map((item) => ({
    ...item,
    fill: avgScoreToColor(item.avgScore),
  }))

  return (
    <div>
      <ChartContainer
        config={CHART_CONFIG}
        role="group"
        aria-label="被提及公司排行：柱长表示提及次数，柱色深浅表示平均信号强度"
        className="aspect-auto w-full"
        style={{ height: Math.max(200, chartData.length * 32) }}
      >
        <BarChart
          data={chartData}
          layout="vertical"
          margin={{ top: 4, right: 16, left: 4, bottom: 4 }}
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
            dataKey="company"
            tick={{ fontSize: 11, fill: 'var(--foreground)' }}
            axisLine={false}
            tickLine={false}
            width={80}
          />
          <ChartTooltip
            cursor={{ fill: 'var(--muted)', fillOpacity: 0.3 }}
            content={
              <ChartTooltipContent
                className="ck-chart-tooltip"
                indicator="line"
                formatter={(value, _name, item) => {
                  const row = item.payload as { signalCount?: number; avgScore?: number } | undefined
                  return [`${row?.signalCount ?? value} 次`, `均分 ${row?.avgScore ?? '—'}`]
                }}
              />
            }
          />
          <Bar dataKey="signalCount" radius={[0, 4, 4, 0]} maxBarSize={24}>
            {chartData.map((entry, i) => (
              <Cell key={i} fill={entry.fill} />
            ))}
          </Bar>
        </BarChart>
      </ChartContainer>

      <p className="text-[10px] sm:text-[11px] text-muted-foreground mt-1">
        Top 10 被提及公司 · 仅统计 ≥3 分信号 · 柱色深浅 = 平均信号强度
      </p>
    </div>
  )
}

/** 均分 3-5 映射为涨色（红）的不同浓度，浅由主题表面色托底。 */
function avgScoreToColor(score: number): string {
  const clamped = Math.max(3, Math.min(5, score))
  const t = (clamped - 3) / 2
  return `color-mix(in srgb, var(--ck-up) ${Math.round(35 + t * 65)}%, var(--ck-surface-2))`
}
