import { dateShanghai } from './format'

export interface BarStamp {
  tradeDate: string
  fetchedAt: string
}

export interface QuoteStamp {
  tradeTime: string
}

/**
 * 盘中快照是否比日线更新：先比交易日，晚于日线才覆盖；
 * 同一交易日再比时间，收盘后入库的官方收盘价不会被 15:00 的快照顶掉。
 * 没有日线时只接受当天快照，避免把多天前的盘中价当成最新价。
 */
export function liveQuoteWins(bar: BarStamp | undefined, quote: QuoteStamp, today: string): boolean {
  const quoteDate = dateShanghai(quote.tradeTime)
  if (!quoteDate) return false
  // 未来日期的快照多半是源端时钟错位，不能拿它覆盖今天
  if (today !== '' && quoteDate > today) return false
  if (!bar) return today !== '' && quoteDate === today
  if (quoteDate !== bar.tradeDate) return quoteDate > bar.tradeDate
  const quoteAt = Date.parse(quote.tradeTime)
  const barAt = Date.parse(bar.fetchedAt)
  return Number.isFinite(quoteAt) && Number.isFinite(barAt) && quoteAt > barAt
}
