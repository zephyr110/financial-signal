import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'
import EmptyData from '@/components/EmptyData'
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'
import { CHART_COLORS as COLORS } from '@/lib/chart-colors'

/**
 * 行业信号趋势（2 小时桶）：哪些行业正在升温。
 * 序列键统一转成 s0/s1…，行业名只作为标签，避免中文进 CSS 变量名。
 */
export default function IndustryTrendChart({ data, watched }) {
  if (!data || data.length < 2) {
    return <EmptyData message="数据不足，需要至少 2 个时间点才能绘制趋势" className="h-[260px]" />
  }

  // 取所有时间桶的并集而非 data[0]：后出现的行业若只取首桶会被整行漏掉。
  const industryKeySet = new Set<string>()
  for (const row of data) {
    for (const key of Object.keys(row)) {
      if (key !== 'time') industryKeySet.add(key)
    }
  }
  const industryKeys = Array.from(industryKeySet)

  let topKeys: string[]
  if (watched && watched.length > 0) {
    topKeys = watched.filter((key: string) => industryKeys.includes(key))
  } else {
    const totals = new Map<string, number>()
    for (const row of data) {
      for (const key of industryKeys) {
        totals.set(key, (totals.get(key) || 0) + (row[key] || 0))
      }
    }
    topKeys = Array.from(totals.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([key]) => key)
  }

  if (topKeys.length === 0) {
    return <EmptyData className="h-[260px]" />
  }

  const series = topKeys.map((industry, index) => ({
    key: `s${index}`,
    industry,
    color: COLORS[index % COLORS.length],
  }))

  const chartData = data.map((row) => {
    const next: Record<string, number | string | null> = { time: row.time }
    for (const item of series) {
      next[item.key] = typeof row[item.industry] === 'number' ? row[item.industry] : null
    }
    return next
  })

  const chartConfig = Object.fromEntries(
    series.map((item) => [item.key, { label: item.industry, color: item.color }]),
  ) as ChartConfig

  return (
    <ChartContainer
      config={chartConfig}
      role="group"
      aria-label={`行业信号趋势：${series.map((item) => item.industry).join('、')}`}
      className="aspect-auto h-[260px] w-full"
    >
      <LineChart data={chartData} margin={{ top: 4, right: 8, left: 8, bottom: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
        <XAxis
          dataKey="time"
          tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
          axisLine={false}
          tickLine={false}
          label={{ value: '时间', position: 'insideBottomRight', offset: -4, style: { fontSize: 11, fill: 'var(--muted-foreground)' } }}
        />
        <YAxis
          tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
          axisLine={false}
          tickLine={false}
          allowDecimals={false}
          width={40}
          label={{ value: '信号数', angle: -90, position: 'center', offset: -28, style: { fontSize: 11, fill: 'var(--muted-foreground)' } }}
        />
        <ChartTooltip
          cursor={{ stroke: 'var(--border)', strokeDasharray: '2 2' }}
          content={
            <ChartTooltipContent
              className="ck-chart-tooltip"
              indicator="line"
              formatter={(value, name) => [`${value} 条`, name]}
            />
          }
        />
        <ChartLegend content={<ChartLegendContent className="text-[11px]" />} />
        {series.map((item) => (
          <Line
            key={item.key}
            type="monotone"
            dataKey={item.key}
            name={item.industry}
            stroke={`var(--color-${item.key})`}
            strokeWidth={2}
            dot={{ r: 2 }}
            activeDot={{ r: 4 }}
            connectNulls
          />
        ))}
      </LineChart>
    </ChartContainer>
  )
}
