import { describe, expect, it } from 'vitest'
import {
  FUND_UNIVERSE,
  fundBoardForCode,
  fundLimitPctBp,
  fundUniverseCodes,
  isFundCode,
} from '../lib/cockpit/fund-codes'

/**
 * 场内基金代码段与默认涨跌幅；板别判错会把基金当股票（或反之）导致手数/费用/限价全错。
 */

describe('场内基金代码段', () => {
  it('沪市 5 开头、深市 15/16/18 开头识别为基金板别', () => {
    expect(fundBoardForCode('510300.SH')).toBe('fund_sh')
    expect(fundBoardForCode('588000.SH')).toBe('fund_sh')
    expect(fundBoardForCode('511010.SH')).toBe('fund_sh')
    expect(fundBoardForCode('159915.SZ')).toBe('fund_sz')
    expect(fundBoardForCode('160105.SZ')).toBe('fund_sz')
    expect(fundBoardForCode('180101.SZ')).toBe('fund_sz')
    expect(fundBoardForCode('600519.SH')).toBeNull()
    expect(fundBoardForCode('300750.SZ')).toBeNull()
    expect(fundBoardForCode('830799.BJ')).toBeNull()
    expect(fundBoardForCode('510300')).toBeNull()
    expect(isFundCode('510300.SH')).toBe(true)
    expect(isFundCode('600519.SH')).toBe(false)
  })

  it('跟踪创业板/科创的基金按 20% 涨跌幅，其余 10%', () => {
    expect(fundLimitPctBp('科创50ETF')).toBe(2_000)
    expect(fundLimitPctBp('创业板ETF')).toBe(2_000)
    // 名称看不出来时看业绩基准（双创 ETF 这类）。
    expect(fundLimitPctBp('双创ETF', '中证科创创业50指数')).toBe(2_000)
    expect(fundLimitPctBp('沪深300ETF', '沪深300指数')).toBe(1_000)
    expect(fundLimitPctBp('黄金ETF')).toBe(1_000)
  })

  it('默认基金池代码唯一且都能识别板别', () => {
    const codes = fundUniverseCodes()
    expect(codes).toHaveLength(FUND_UNIVERSE.length)
    expect(new Set(codes).size).toBe(codes.length)
    for (const code of codes) expect(fundBoardForCode(code)).not.toBeNull()
  })
})
