import { useState, type KeyboardEvent, type PointerEvent } from 'react'
import type { MarketIndex } from '@/lib/cockpit/types'
import { formatPrice, formatShortDate, formatSignedPct } from '@/lib/cockpit/format'
import { CHART_COLORS } from '@/lib/chart-colors'
import { lineSegments, niceTicks, spreadIndices } from '@/lib/chart-utils'
import { cn } from '@/lib/utils'

/**
 * 多指数走势：各自以窗口首日收盘归一为 0，共用一条涨跌幅纵轴，避免多纵轴误导。
 * 悬停或键盘方向键查看逐日收盘点位；区间筛选只改变展示窗口。
 */

const W = 680
const H = 240
const M = { top: 10, right: 12, bottom: 26, left: 52 }
const PLOT_W = W - M.left - M.right
const PLOT_H = H - M.top - M.bottom

const RANGES = [
  { key: 20, label: '近20日' },
  { key: 10, label: '近10日' },
  { key: 5, label: '近5日' },
] as const

type RangeKey = (typeof RANGES)[number]['key']

function tone(value: number): string {
  return value > 0 ? 'ck-up' : value < 0 ? 'ck-down' : 'ck-flat'
}

function pctTick(value: number): string {
  if (Math.abs(value) < 1e-9) return '0%'
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}%`
}

export function IndexTrendChart({ indices }: { indices: MarketIndex[] }) {
  const [range, setRange] = useState<RangeKey>(20)
  const [hoverSlot, setHoverSlot] = useState<number | null>(null)

  const usable = indices
    .map((index, colorIndex) => ({
      index,
      color: CHART_COLORS[colorIndex] ?? '#64748b',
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

  const x = (slot: number) => M.left + (slot / (span - 1)) * PLOT_W
  const y = (value: number) => M.top + (1 - (value - lo) / (hi - lo)) * PLOT_H
  const yTicks = niceTicks(lo, hi, 4)
  const xTickSlots = spreadIndices(span, 5)

  const dated = usable
    .map((item) => item.index)
    .find((index) => Array.isArray(index.dates) && index.dates.length >= span)
  const dateAt = (slot: number): string | null => {
    if (!dated?.dates) return null
    return dated.dates[dated.dates.length - span + slot] ?? null
  }
  const slotLabel = (slot: number): string => {
    const date = dateAt(slot)
    return date ? formatShortDate(date) : `T-${span - 1 - slot}`
  }

  const hovered = hoverSlot != null && hoverSlot >= 0 && hoverSlot < span ? hoverSlot : null
  const hoverLeftPct = hovered == null ? 0 : (x(hovered) / W) * 100
  const tooltipRightAligned = hoverLeftPct > 60
  const legendSummary = series
    .map((item) => `${item.index.name}${formatSignedPct(item.pcts[item.pcts.length - 1])}`)
    .join('，')

  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const px = ((event.clientX - rect.left) / rect.width) * W
    const ratio = (px - M.left) / PLOT_W
    const slot = Math.round(ratio * (span - 1))
    setHoverSlot(Math.max(0, Math.min(span - 1, slot)))
  }

  function handleKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    if (event.key === 'Escape') {
      setHoverSlot(null)
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setHoverSlot((prev) => {
      if (prev == null) return event.key === 'ArrowLeft' ? span - 1 : 0
      const next = prev + (event.key === 'ArrowLeft' ? -1 : 1)
      return Math.max(0, Math.min(span - 1, next))
    })
  }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] text-muted-foreground">
        {series.map((item) => {
          const latestPct = item.pcts[item.pcts.length - 1]
          return (
            <span key={item.index.code} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block h-0.5 w-3 rounded-full"
                style={{ backgroundColor: item.color }}
                aria-hidden="true"
              />
              {item.index.name}
              <span className={cn('tabular-nums', tone(latestPct))}>{formatSignedPct(latestPct)}</span>
            </span>
          )
        })}
        <div className="ml-auto flex flex-wrap items-center gap-1" role="group" aria-label="时间范围">
          {RANGES.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-pressed={range === item.key}
              onClick={() => {
                setRange(item.key)
                setHoverSlot(null)
              }}
              className={cn(
                'rounded-full border px-2.5 py-0.5 transition-colors',
                range === item.key
                  ? 'border-primary/50 bg-primary/10 text-foreground'
                  : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="relative mt-2">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full touch-pan-y outline-none focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
          role="img"
          tabIndex={0}
          aria-label={`指数走势：近 ${span} 个交易日，按区间首日收盘归一。${legendSummary}。悬停或按方向键查看逐日明细。`}
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHoverSlot(null)}
          onKeyDown={handleKeyDown}
        >
          {yTicks.map((tick) => (
            <g key={tick}>
              <line
                x1={M.left}
                x2={W - M.right}
                y1={y(tick)}
                y2={y(tick)}
                stroke="currentColor"
                strokeWidth={1}
                className="text-border"
                strokeOpacity={0.6}
              />
              <text
                x={M.left - 6}
                y={y(tick)}
                textAnchor="end"
                dominantBaseline="middle"
                className="fill-current text-[10px] text-muted-foreground tabular-nums"
              >
                {pctTick(tick)}
              </text>
            </g>
          ))}

          <line
            x1={M.left}
            x2={W - M.right}
            y1={y(0)}
            y2={y(0)}
            stroke="currentColor"
            strokeDasharray="3 3"
            strokeWidth={1}
            className="text-border"
          />

          {series.map((item) => {
            const plotted: Array<number | null> = [
              ...Array.from({ length: item.offset }, () => null),
              ...item.pcts,
            ]
            return lineSegments(plotted, x, y).map((segment, index) => (
              <polyline
                key={`${item.index.code}-${index}`}
                points={segment}
                fill="none"
                stroke={item.color}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))
          })}

          {hovered != null && (
            <>
              <line
                x1={x(hovered)}
                x2={x(hovered)}
                y1={M.top}
                y2={H - M.bottom}
                stroke="currentColor"
                strokeDasharray="2 2"
                strokeWidth={1}
                className="text-border"
              />
              {series.map((item) => {
                const value = item.pcts[hovered - item.offset]
                if (value == null) return null
                return <circle key={item.index.code} cx={x(hovered)} cy={y(value)} r={3.5} fill={item.color} />
              })}
            </>
          )}

          {xTickSlots.map((slot) => (
            <text
              key={slot}
              x={x(slot)}
              y={H - 8}
              textAnchor={slot === 0 ? 'start' : slot === span - 1 ? 'end' : 'middle'}
              className="fill-current text-[10px] text-muted-foreground tabular-nums"
            >
              {slotLabel(slot)}
            </text>
          ))}
        </svg>

        {hovered != null && (
          <div
            className="pointer-events-none absolute top-0 z-10 w-56 rounded-lg border bg-card p-2.5 text-[11px] shadow-lg"
            style={{ left: `${hoverLeftPct}%`, transform: tooltipRightAligned ? 'translateX(calc(-100% - 8px))' : 'translateX(8px)' }}
          >
            <p className="mb-1.5 font-medium tabular-nums">{dateAt(hovered) ?? `T-${span - 1 - hovered}`}</p>
            <dl className="grid gap-1">
              {series.map((item) => {
                const value = item.pcts[hovered - item.offset] == null ? null : hovered - item.offset
                const close = value == null ? null : item.values[value]
                const pct = value == null ? null : item.pcts[value]
                return (
                  <div className="flex items-center justify-between gap-3" key={item.index.code}>
                    <dt className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <span
                        className="inline-block size-1.5 rounded-full"
                        style={{ backgroundColor: item.color }}
                        aria-hidden="true"
                      />
                      {item.index.name}
                    </dt>
                    <dd className="tabular-nums">
                      {close == null ? '—' : formatPrice(close)}
                      {pct != null && <span className={cn('ml-1.5', tone(pct))}>{formatSignedPct(pct)}</span>}
                    </dd>
                  </div>
                )
              })}
            </dl>
          </div>
        )}
      </div>
    </div>
  )
}
