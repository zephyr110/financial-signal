import { useState, type KeyboardEvent, type PointerEvent } from 'react'
import { formatCny, formatShortDate } from '@/lib/cockpit/format'
import type { PaperSummary } from '@/lib/paper/summary'
import { cn } from '@/lib/utils'
import { formatBpPct, positiveTone } from './labels'

/**
 * 净值走势：投资经理净值（元）与上证指数按初始资金折算的资金曲线，同一纵轴直接可比。
 * 悬停或键盘方向键查看逐日明细；区间筛选改变展示窗口，不改变口径。
 */

type NavPoint = PaperSummary['nav']['series'][number]

const W = 680
const H = 240
const M = { top: 10, right: 12, bottom: 26, left: 58 }
const PLOT_W = W - M.left - M.right
const PLOT_H = H - M.top - M.bottom

const RANGES = [
  { key: 'all', label: '全部' },
  { key: 120, label: '近120日' },
  { key: 60, label: '近60日' },
  { key: 20, label: '近20日' },
] as const

type RangeKey = (typeof RANGES)[number]['key']

function lineSegments(values: Array<number | null>, x: (i: number) => number, y: (v: number) => number): string[] {
  const segments: string[] = []
  let current: string[] = []
  values.forEach((value, index) => {
    if (value == null) {
      if (current.length > 1) segments.push(current.join(' '))
      current = []
      return
    }
    current.push(`${x(index).toFixed(1)},${y(value).toFixed(1)}`)
  })
  if (current.length > 1) segments.push(current.join(' '))
  return segments
}

function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo
  if (!(span > 0)) return [lo]
  const raw = span / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const norm = raw / mag
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag
  const ticks: number[] = []
  for (let value = Math.ceil(lo / step) * step; value <= hi + step * 1e-6; value += step) ticks.push(value)
  return ticks
}

/** 纵轴刻度按万元/元展示，避免出现 50052663 这种裸分数值。 */
function tickLabel(cents: number): string {
  const yuan = cents / 100
  if (Math.abs(yuan) >= 10_000) return `¥${(yuan / 10_000).toFixed(2)}万`
  return `¥${Math.round(yuan).toLocaleString('zh-CN')}`
}

function indexLabel(cents: number): string {
  return (cents / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export function NavChart({
  series,
  benchmarkName,
}: {
  series: PaperSummary['nav']['series']
  benchmarkName: string
}) {
  const [range, setRange] = useState<RangeKey>('all')
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)

  const usable = series.filter((point) => point.totalEquityCents > 0)
  const points: NavPoint[] = range === 'all' ? usable : usable.slice(-range)
  if (points.length < 2) {
    return (
      <div className="flex h-12 items-center justify-center rounded-lg border border-dashed text-[11px] text-muted-foreground">
        净值点不足两个，先等几个交易日
      </div>
    )
  }

  const baseCents = points[0].totalEquityCents
  const benchBase = points.find((point) => point.benchmarkCloseCents != null)?.benchmarkCloseCents ?? null
  const agentEquities = points.map((point) => point.totalEquityCents)
  const benchEquities = points.map((point) => point.benchmarkCloseCents != null && benchBase
    ? (baseCents * point.benchmarkCloseCents) / benchBase
    : null)
  const benchValues = benchEquities.filter((value): value is number => value != null)
  const domainValues = [...agentEquities, ...benchValues, baseCents]
  const rawMin = Math.min(...domainValues)
  const rawMax = Math.max(...domainValues)
  const pad = (rawMax - rawMin) * 0.08 || rawMax * 0.001 || 1
  const lo = rawMin - pad
  const hi = rawMax + pad

  const x = (index: number) => M.left + (index / (points.length - 1)) * PLOT_W
  const y = (value: number) => M.top + (1 - (value - lo) / (hi - lo)) * PLOT_H
  const agentPaths = lineSegments(agentEquities, x, y)
  const benchPaths = lineSegments(benchEquities, x, y)
  const yTicks = niceTicks(lo, hi, 4)

  const xTickCount = Math.min(5, points.length)
  const xTickIndices = Array.from({ length: xTickCount }, (_, i) =>
    Math.round((i * (points.length - 1)) / (xTickCount - 1)),
  ).filter((value, index, arr) => arr.indexOf(value) === index)

  const agentFinal = agentEquities[agentEquities.length - 1]
  const benchFinal = benchValues.length ? benchValues[benchValues.length - 1] : null
  const agentFinalPct = (agentFinal / baseCents - 1) * 100
  const benchFinalPct = benchFinal == null ? null : (benchFinal / baseCents - 1) * 100

  const hovered = hoverIndex != null && hoverIndex >= 0 && hoverIndex < points.length ? points[hoverIndex] : null
  const hoveredBench = hovered && hoverIndex != null ? benchEquities[hoverIndex] : null
  const hoveredCumPct = hovered ? (hovered.totalEquityCents / baseCents - 1) * 100 : null
  const hoveredBenchCumPct = hoveredBench == null ? null : (hoveredBench / baseCents - 1) * 100
  const hoveredExcessPct = hoveredCumPct != null && hoveredBenchCumPct != null ? hoveredCumPct - hoveredBenchCumPct : null
  const hoverLeftPct = hoverIndex == null ? 0 : (x(hoverIndex) / W) * 100
  const tooltipRightAligned = hoverLeftPct > 60

  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const px = ((event.clientX - rect.left) / rect.width) * W
    const ratio = (px - M.left) / PLOT_W
    const index = Math.round(ratio * (points.length - 1))
    setHoverIndex(Math.max(0, Math.min(points.length - 1, index)))
  }

  function handleKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    if (event.key === 'Escape') {
      setHoverIndex(null)
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setHoverIndex((prev) => {
      if (prev == null) return event.key === 'ArrowLeft' ? points.length - 1 : 0
      const next = prev + (event.key === 'ArrowLeft' ? -1 : 1)
      return Math.max(0, Math.min(points.length - 1, next))
    })
  }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-0.5 w-3 rounded-full bg-primary" aria-hidden="true" />
          投资经理净值
          <span className="tabular-nums text-foreground">{formatCny(agentFinal)}</span>
          <span className={cn('tabular-nums', positiveTone(agentFinalPct))}>{formatBpPct(agentFinalPct * 100)}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-0.5 w-3 rounded-full bg-muted-foreground/60" aria-hidden="true" />
          {benchmarkName}折算
          <span className="tabular-nums text-foreground">{benchFinal == null ? '—' : formatCny(benchFinal)}</span>
          <span className="tabular-nums">{formatBpPct(benchFinalPct == null ? null : benchFinalPct * 100)}</span>
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1" role="group" aria-label="时间范围">
          {RANGES.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-pressed={range === item.key}
              onClick={() => {
                setRange(item.key)
                setHoverIndex(null)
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
          aria-label={`净值走势：投资经理 ${formatCny(agentFinal)}（${formatBpPct(agentFinalPct * 100)}），${benchmarkName}按初始资金折算 ${benchFinal == null ? '暂不可用' : `${formatCny(benchFinal)}（${formatBpPct(benchFinalPct == null ? null : benchFinalPct * 100)}）`}。悬停或按方向键查看逐日明细。`}
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHoverIndex(null)}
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
                {tickLabel(tick)}
              </text>
            </g>
          ))}

          <line
            x1={M.left}
            x2={W - M.right}
            y1={y(baseCents)}
            y2={y(baseCents)}
            stroke="currentColor"
            strokeDasharray="3 3"
            strokeWidth={1}
            className="text-border"
          />
          <text
            x={W - M.right}
            y={y(baseCents) - 4}
            textAnchor="end"
            className="fill-current text-[10px] text-muted-foreground"
          >
            初始资金
          </text>

          {benchPaths.map((segment, index) => (
            <polyline
              key={`bench-${index}`}
              points={segment}
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              className="text-muted-foreground/60"
            />
          ))}
          {agentPaths.map((segment, index) => (
            <polyline
              key={`agent-${index}`}
              points={segment}
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              className="text-primary"
            />
          ))}

          {hoverIndex != null && (
            <>
              <line
                x1={x(hoverIndex)}
                x2={x(hoverIndex)}
                y1={M.top}
                y2={H - M.bottom}
                stroke="currentColor"
                strokeDasharray="2 2"
                strokeWidth={1}
                className="text-border"
              />
              {benchEquities[hoverIndex] != null && (
                <circle cx={x(hoverIndex)} cy={y(benchEquities[hoverIndex] as number)} r={3.5} className="fill-muted-foreground" />
              )}
              <circle cx={x(hoverIndex)} cy={y(points[hoverIndex].totalEquityCents)} r={3.5} className="fill-primary" />
            </>
          )}

          {xTickIndices.map((index) => (
            <text
              key={index}
              x={x(index)}
              y={H - 8}
              textAnchor={index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'}
              className="fill-current text-[10px] text-muted-foreground tabular-nums"
            >
              {formatShortDate(points[index].tradeDate)}
            </text>
          ))}
        </svg>

        {hovered && hoverIndex != null && (
          <div
            className="pointer-events-none absolute top-0 z-10 w-48 rounded-lg border bg-card p-2.5 text-[11px] shadow-lg"
            style={{ left: `${hoverLeftPct}%`, transform: tooltipRightAligned ? 'translateX(calc(-100% - 8px))' : 'translateX(8px)' }}
          >
            <p className="mb-1.5 font-medium tabular-nums">{hovered.tradeDate}</p>
            <dl className="grid gap-1">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted-foreground">投资经理净值</dt>
                <dd className="tabular-nums">{formatCny(hovered.totalEquityCents)}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted-foreground">当日收益</dt>
                <dd className={cn('tabular-nums', positiveTone(hovered.dailyReturnBp))}>{formatBpPct(hovered.dailyReturnBp)}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted-foreground">累计收益</dt>
                <dd className={cn('tabular-nums', positiveTone(hoveredCumPct))}>{formatBpPct(hoveredCumPct == null ? null : hoveredCumPct * 100)}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted-foreground">{benchmarkName}收盘</dt>
                <dd className="tabular-nums">{hovered.benchmarkCloseCents == null ? '—' : indexLabel(hovered.benchmarkCloseCents)}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted-foreground">基准累计</dt>
                <dd className="tabular-nums">{formatBpPct(hoveredBenchCumPct == null ? null : hoveredBenchCumPct * 100)}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted-foreground">超额</dt>
                <dd className={cn('tabular-nums', positiveTone(hoveredExcessPct))}>{formatBpPct(hoveredExcessPct == null ? null : hoveredExcessPct * 100)}</dd>
              </div>
            </dl>
          </div>
        )}
      </div>
    </div>
  )
}
