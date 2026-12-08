import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PAPER_CASH_CENTS,
  PAPER_CASH_MAX_CENTS,
  PAPER_CASH_MIN_CENTS,
  centsToYuanInput,
  paperCashError,
  yuanToCents,
} from '../lib/paper/cash'

/** 本金输入解析：以元为单位、最多两位小数，最终落库一律整数分。 */
describe('paper cash helpers', () => {
  it('解析整元、两位小数、千分位与空白', () => {
    expect(yuanToCents('200000')).toBe(20_000_000)
    expect(yuanToCents('123456.78')).toBe(12_345_678)
    expect(yuanToCents('12.3')).toBe(1_230)
    expect(yuanToCents('0.5')).toBe(50)
    expect(yuanToCents('10,000,000')).toBe(1_000_000_000)
    expect(yuanToCents(' 50000 ')).toBe(5_000_000)
  })

  it('拒绝非法格式与超出安全整数的输入', () => {
    expect(yuanToCents('')).toBeNull()
    expect(yuanToCents('abc')).toBeNull()
    expect(yuanToCents('.5')).toBeNull()
    expect(yuanToCents('12.')).toBeNull()
    expect(yuanToCents('12.345')).toBeNull()
    expect(yuanToCents('1e6')).toBeNull()
    expect(yuanToCents('-10000')).toBeNull()
    expect(yuanToCents('999999999999999999999')).toBeNull()
  })

  it('分转输入值保留必要精度', () => {
    expect(centsToYuanInput(20_000_000)).toBe('200000')
    expect(centsToYuanInput(12_345_600)).toBe('123456')
    expect(centsToYuanInput(12_345_678)).toBe('123456.78')
    expect(centsToYuanInput(50)).toBe('0.50')
    expect(centsToYuanInput(Number.NaN)).toBe('')
  })

  it('校验范围与整数分，错误文案可读', () => {
    expect(DEFAULT_PAPER_CASH_CENTS).toBe(20_000_000)
    expect(paperCashError(PAPER_CASH_MIN_CENTS)).toBeNull()
    expect(paperCashError(PAPER_CASH_MAX_CENTS)).toBeNull()
    expect(paperCashError(null)).toContain('有效金额')
    expect(paperCashError(20_000_001.5)).toContain('有效金额')
    expect(paperCashError(PAPER_CASH_MIN_CENTS - 1)).toContain('¥10,000')
    expect(paperCashError(PAPER_CASH_MAX_CENTS + 1)).toContain('¥10,000,000')
  })
})
