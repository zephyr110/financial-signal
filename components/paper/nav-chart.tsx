import { Disclosure } from '@/components/cockpit/bits'
import { formatCny, formatShortDate } from '@/lib/cockpit/format'
import type { PaperSummary } from '@/lib/paper/summary'
import { cn } from '@/lib/utils'
import { formatBpPct, positiveTone } from './labels'

/**
 * 实验净值 vs 基准：同一时间轴、同一百分比口径，两条线直接可比。
 * 连续缺基准的日子断开折线，而不是把缺口画成假数据。
 */

const W = 640
const H = 140
const PAD = 6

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

export function NavChart({
  series,
  benchmarkName,
}: {
  series: PaperSummary['nav']['series']
  benchmarkName: string
}) {
  const points = series.filter((point) => point.totalEquityCents > 0)
  if (points.length < 2) {
    return (
      <div className="flex h-12 items-center justify-center rounded-lg border border-dashed text-[11px] text-muted-foreground">
        净值点不足两个，先等几个交易日
      </div>
    )
  }
  const equityBase = points[0].totalEquityCents
  const benchBase = points.find((point) => point.benchmarkCloseCents != null)?.benchmarkCloseCents ?? null
  const equityPct = points.map((point) => (point.totalEquityCents / equityBase - 1) * 100)
  const benchPct = points.map((point) => point.benchmarkCloseCents != null && benchBase
    ? (point.benchmarkCloseCents / benchBase - 1) * 100
    : null)
  const benchValues = benchPct.filter((value): value is number => value != null)
  const all = [...equityPct, ...benchValues, 0]
  const min = Math.min(...all)
  const max = Math.max(...all)
  const span = max - min || 1
  const y = (value: number) => PAD + (1 - (value - min) / span) * (H - 2 * PAD)
  const x = (index: number) => PAD + (index / (points.length - 1)) * (W - 2 * PAD)
  const equityPaths = lineSegments(equityPct, x, y)
  const benchPaths = lineSegments(benchPct, x, y)
  const equityFinal = equityPct[equityPct.length - 1]
  const benchFinal = [...benchPct].reverse().find((value): value is number => value != null) ?? null
  const zeroY = y(0)

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block size-1.5 rounded-full bg-primary" aria-hidden="true" />
          投资经理
          <span className={cn('tabular-nums', positiveTone(equityFinal))}>{formatBpPct(equityFinal * 100)}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block size-1.5 rounded-full bg-muted-foreground/60" aria-hidden="true" />
          {benchmarkName}
          <span className="tabular-nums">{formatBpPct(benchFinal == null ? null : benchFinal * 100)}</span>
        </span>
        <span className="ml-auto">起点 {formatShortDate(points[0].tradeDate)} · 按交易日等距</span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-2 w-full"
        role="img"
        aria-label={`净值走势：投资经理 ${formatBpPct(equityFinal * 100)}，${benchmarkName} 同期 ${formatBpPct(benchFinal == null ? null : benchFinal * 100)}`}
      >
        <line
          x1={PAD}
          x2={W - PAD}
          y1={zeroY}
          y2={zeroY}
          className="text-border"
          stroke="currentColor"
          strokeDasharray="3 3"
          strokeWidth={1}
        />
        {benchPaths.map((segment, index) => (
          <polyline
            key={`bench-${index}`}
            points={segment}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            className="text-muted-foreground/50"
          />
        ))}
        {equityPaths.map((segment, index) => (
          <polyline
            key={`equity-${index}`}
            points={segment}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            className="text-primary"
          />
        ))}
      </svg>
      <Disclosure className="mt-1" title="逐日净值" hint={`${points.length} 个交易日`} keepMounted={false}>
        <div className="max-h-64 overflow-auto rounded-lg border">
          <table className="w-full text-[12px]">
            <thead className="sticky top-0 bg-card">
              <tr className="text-muted-foreground">
                <th scope="col" className="px-3 py-1.5 text-left font-medium">日期</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">总资产</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">投资经理累计</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">{benchmarkName}同期</th>
              </tr>
            </thead>
            <tbody>
              {points.map((point, index) => (
                <tr className="border-t" key={point.tradeDate}>
                  <td className="px-3 py-1.5 text-muted-foreground">{formatShortDate(point.tradeDate)}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{formatCny(point.totalEquityCents)}</td>
                  <td className={cn('px-3 py-1.5 text-right tabular-nums', positiveTone(equityPct[index]))}>
                    {formatBpPct(equityPct[index] * 100)}
                  </td>
                  <td className="px-3 py-1.5 text-right tabular-nums">
                    {benchPct[index] == null ? '—' : formatBpPct((benchPct[index] as number) * 100)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Disclosure>
    </div>
  )
}
