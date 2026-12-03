import { describe, it, expect } from 'vitest'
import { liveQuoteWins } from '../lib/cockpit/live-price'

const TODAY = '2026-12-03'
const QUOTE_TODAY_0935 = '2026-12-03T01:35:00.000Z' // 上海 09:35

describe('liveQuoteWins', () => {
  it('晚于日线的盘中快照覆盖价格', () => {
    expect(liveQuoteWins(
      { tradeDate: '2026-12-02', fetchedAt: '2026-12-02T07:00:00.000Z' },
      { tradeTime: QUOTE_TODAY_0935 },
      TODAY,
    )).toBe(true)
  })

  it('同一交易日要求快照晚于日线入库', () => {
    const bar = { tradeDate: TODAY, fetchedAt: '2026-12-03T00:00:00.000Z' } // 08:00
    expect(liveQuoteWins(bar, { tradeTime: QUOTE_TODAY_0935 }, TODAY)).toBe(true)
  })

  it('收盘后入库的官方收盘价不被 15:00 快照顶掉', () => {
    expect(liveQuoteWins(
      { tradeDate: TODAY, fetchedAt: '2026-12-03T07:05:00.000Z' },
      { tradeTime: '2026-12-03T07:00:00.000Z' },
      TODAY,
    )).toBe(false)
  })

  it('过期快照不覆盖更新交易日的日线', () => {
    expect(liveQuoteWins(
      { tradeDate: TODAY, fetchedAt: '2026-12-03T00:00:00.000Z' },
      { tradeTime: '2026-12-02T07:00:00.000Z' },
      TODAY,
    )).toBe(false)
  })

  it('没有日线时只接受当天快照', () => {
    expect(liveQuoteWins(undefined, { tradeTime: QUOTE_TODAY_0935 }, TODAY)).toBe(true)
    expect(liveQuoteWins(undefined, { tradeTime: '2026-12-02T07:00:00.000Z' }, TODAY)).toBe(false)
  })

  it('未来日期的快照不覆盖', () => {
    const tomorrow = { tradeTime: '2026-12-04T01:35:00.000Z' } // 上海 12-04 09:35
    expect(liveQuoteWins(undefined, tomorrow, TODAY)).toBe(false)
    expect(liveQuoteWins(
      { tradeDate: TODAY, fetchedAt: '2026-12-03T00:00:00.000Z' },
      tomorrow,
      TODAY,
    )).toBe(false)
  })

  it('时间戳无效时不覆盖', () => {
    expect(liveQuoteWins(
      { tradeDate: TODAY, fetchedAt: 'garbage' },
      { tradeTime: QUOTE_TODAY_0935 },
      TODAY,
    )).toBe(false)
    expect(liveQuoteWins(undefined, { tradeTime: 'garbage' }, TODAY)).toBe(false)
  })
})
