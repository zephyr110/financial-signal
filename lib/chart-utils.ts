/** 手绘 SVG 图表共用的折线与刻度计算。 */

export function lineSegments(values: Array<number | null>, x: (i: number) => number, y: (v: number) => number): string[] {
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

export function niceTicks(lo: number, hi: number, count: number): number[] {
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

/** 在 length 个点上均匀取至多 max 个刻度下标，去重后返回。 */
export function spreadIndices(length: number, max: number): number[] {
  const count = Math.min(max, length)
  if (count < 2) return [0]
  return Array.from({ length: count }, (_, i) => Math.round((i * (length - 1)) / (count - 1)))
    .filter((value, index, arr) => arr.indexOf(value) === index)
}
