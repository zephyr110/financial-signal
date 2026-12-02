import { describe, expect, it } from 'vitest'
import { formatYiCompact } from '@/lib/cockpit/format'

describe('formatYiCompact', () => {
  it('取整后越过 1 万亿时切换单位，不显示「10,000 亿」', () => {
    expect(formatYiCompact(9999.6)).toBe('1.00 万亿')
    expect(formatYiCompact(21437.36)).toBe('2.14 万亿')
  })

  it('未越界时按亿取整并带千分位', () => {
    expect(formatYiCompact(9999.4)).toBe('9,999 亿')
    expect(formatYiCompact(1839.01)).toBe('1,839 亿')
  })

  it('非有限值显示破折号', () => {
    expect(formatYiCompact(Number.NaN)).toBe('—')
  })
})
