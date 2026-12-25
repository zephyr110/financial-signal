import { describe, expect, it } from 'vitest'
import { formatSignedCny, formatYiCompact } from '@/lib/cockpit/format'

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

describe('formatSignedCny', () => {
  it('正负号放在货币符号前，零不带符号', () => {
    expect(formatSignedCny(52_663)).toBe('+¥526.63')
    expect(formatSignedCny(-38_572)).toBe('-¥385.72')
    expect(formatSignedCny(0)).toBe('¥0.00')
  })

  it('compact 保留万/亿压缩', () => {
    expect(formatSignedCny(2_000_000, true)).toBe('+¥2.00万')
    expect(formatSignedCny(-2_000_000, true)).toBe('-¥2.00万')
    expect(formatSignedCny(-38_572, true)).toBe('-¥385.72')
  })

  it('空值与非有限值显示破折号', () => {
    expect(formatSignedCny(null)).toBe('—')
    expect(formatSignedCny(undefined)).toBe('—')
    expect(formatSignedCny(Number.NaN)).toBe('—')
  })
})
