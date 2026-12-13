import { useState } from 'react'
import { CartesianGrid, Line, LineChart, ReferenceLine, XAxis, YAxis } from 'recharts'
import type { MarketIndex } from '@/lib/cockpit/types'
import { formatPrice, formatShortDate, formatSignedPct } from '@/lib/cockpit/format'
import { niceTicks } from '@/lib/chart-utils'
import { ChartContainer, ChartTooltip, type ChartConfig } from '@/components/ui/chart'
import { cn } from '@/lib/utils'

/**
 * 多指数走势：各自以窗口首日收盘归一为 0，共用一条涨跌幅纵轴，避免多纵轴误导。
 * 区间筛选只改变展示窗口；悬停、方向键或读屏查看逐日明细。
 */

// chart-2/3 是涨跌语义色，指数序列改用 chart-1/5/4，深色模式随主题自动切换。
const SERIES_COLORS = ['var(--chart-1)', 'var(--chart-5)', 'var(--chart-4)'] as const

const RANGES = [
  { key: 20, label: '近20个交易日' },
  { key: 10, label: '近10个交易日' },
  { key: 5, label: '近5个交易日' },
] as const

type RangeKey = (typeof RANGES)[number]['key']

type TrendRow = {
  slot: number
  label: string
  date: string | null
} & Record<string, number | string | null>

function tone(value: number): string {
  return value > 0 ? 'ck-up' : value < 0 ? 'ck-down' : 'ck-flat'
}

function pctTick(value: number): string {
  if (Math.abs(value) < 1e-9) return '0%'
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}%`
}

export function IndexTrendChart({ indices }: { indices: MarketIndex[] }) {
  const [range, setRange] = useState<RangeKey>(20)

  const usable = indices
    .map((index, colorIndex) => ({
      index,
      key: `s${colorIndex}`,
      color: SERIES_COLORS[colorIndex] ?? 'var(--chart-4)',
      values: index.sparkline.filter((value) => Number.isFinite(value)),
    }))
    .filter((item) => item.values.length > 1)
  const span = usable.length ? Math.min(range, Math.max(...usable.map((item) => item.values.length))) : 0
  if (usable.length === 0 || span < 2) return null

  const series = usable
    .map((item) => {
      const values = item.values.slice(-span)
      const base = values[0]
      if (!(base > 0)) return null
      return {
        ...item,
        values,
        pcts: values.map((value) => (value / base - 1) * 100),
        offset: span - values.length,
      }
    })
    .filter((item): item is NonNullable<typeof item> => item != null)
  if (series.length === 0) return null

  const allPcts = series.flatMap((item) => item.pcts)
  const rawMin = Math.min(0, ...allPcts)
  const rawMax = Math.max(0, ...allPcts)
  const pad = (rawMax - rawMin) * 0.08 || 0.5
  const lo = rawMin - pad
  const hi = rawMax + pad
  const yTicks = niceTicks(lo, hi, 4)

  const dated = usable
    .map((item) => item.index)
    .find((index) => Array.isArray(index.dates) && index.dates.length >= span)
  const dateAt = (slot: number): string | null => {
    if (!dated?.dates) return null
    return dated.dates[dated.dates.length - span + slot] ?? null
  }

  const rows: TrendRow[] = Array.from({ length: span }, (_, slot) => {
    const date = dateAt(slot)
    const row: TrendRow = {
      slot,
      date,
      label: date ? formatShortDate(date) : `T-${span - 1 - slot}`,
    }
    for (const item of series) {
      const local = slot - item.offset
      row[`pct-${item.key}`] = local >= 0 ? item.pcts[local] : null
      row[`close-${item.key}`] = local >= 0 ? item.values[local] : null
    }
    return row
  })

  const chartConfig = Object.fromEntries(
    series.map((item) => [item.key, { label: item.index.name, color: item.color }]),
  ) as ChartConfig

  const legendSummary = series
    .map((item) => `${item.index.name}${formatSignedPct(item.pcts[item.pcts.length - 1])}`)
    .join('，')

  return (
    <div>
      <div className="ck-chart-legend">
        {series.map((item) => {
          const latestPct = item.pcts[item.pcts.length - 1]
          return (
            <span key={item.index.code} className="ck-chart-legend-item">
              <span
                className="ck-chart-swatch"
                style={{ backgroundColor: item.color }}
                aria-hidden="true"
              />
              {item.index.name}
              <span className={cn('tabular-nums', tone(latestPct))}>{formatSignedPct(latestPct)}</span>
            </span>
          )
        })}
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
        aria-label={`指数走势：近 ${span} 个交易日，按区间首日收盘归一。${legendSummary}。`}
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
            width={52}
            tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
            tickFormatter={pctTick}
            ticks={yTicks}
            domain={[lo, hi]}
            axisLine={false}
            tickLine={false}
            tickMargin={4}
          />
          <ReferenceLine y={0} stroke="var(--border)" strokeDasharray="3 3" />
          <ChartTooltip
            cursor={{ stroke: 'var(--border)', strokeDasharray: '2 2' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null
              const row = payload[0]?.payload as TrendRow | undefined
              if (!row) return null
              return (
                <div className="ck-chart-tooltip w-56 p-2.5">
                  <p className="mb-1.5 font-medium tabular-nums">{row.date ?? row.label}</p>
                  <dl className="grid gap-1">
                    {series.map((item) => {
                      const close = row[`close-${item.key}`]
                      const pct = row[`pct-${item.key}`]
                      return (
                        <div className="flex items-center justify-between gap-3" key={item.key}>
                          <dt className="inline-flex items-center gap-1.5 text-muted-foreground">
                            <span
                              className="inline-block size-1.5 rounded-full"
                              style={{ backgroundColor: item.color }}
                              aria-hidden="true"
                            />
                            {item.index.name}
                          </dt>
                          <dd className="tabular-nums">
                            {typeof close === 'number' ? formatPrice(close) : '—'}
                            {typeof pct === 'number' && (
                              <span className={cn('ml-1.5', tone(pct))}>{formatSignedPct(pct)}</span>
                            )}
                          </dd>
                        </div>
                      )
                    })}
                  </dl>
                </div>
              )
            }}
          />
          {series.map((item) => (
            <Line
              key={item.key}
              type="linear"
              dataKey={`pct-${item.key}`}
              name={item.index.name}
              stroke={`var(--color-${item.key})`}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 3.5, stroke: 'var(--card)', strokeWidth: 1.5 }}
              isAnimationActive={false}
              connectNulls={false}
            />
          ))}
        </LineChart>
      </ChartContainer>

      <table className="sr-only">
        <caption>指数走势逐日涨跌幅（按区间首日归一）</caption>
        <thead>
          <tr>
            <th scope="col">日期</th>
            {series.map((item) => (
              <th scope="col" key={item.key}>{item.index.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.slot}>
              <th scope="row">{row.date ?? row.label}</th>
              {series.map((item) => {
                const pct = row[`pct-${item.key}`]
                return <td key={item.key}>{typeof pct === 'number' ? formatSignedPct(pct) : '—'}</td>
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
