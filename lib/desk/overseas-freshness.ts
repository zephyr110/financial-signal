/**
 * 外盘行情新鲜度：纯函数，服务端评分与客户端展示共用同一口径。
 * trade_time 超过 4 个日历日（覆盖美股周末/节假日），或本次抓取已超 48 小时，都视为源停更。
 */
export const OVERSEAS_TRADE_MAX_MS = 4 * 24 * 3600_000
export const OVERSEAS_FETCH_MAX_MS = 48 * 3600_000
/** 允许 1 小时时钟偏差；更远的未来时间说明源端时间不可信，按陈旧处理。 */
export const OVERSEAS_FUTURE_SKEW_MS = 3600_000

export interface OverseasFreshnessQuote {
  tradeTime: string
  fetchedAt: string
  sourceId?: string
}

export function isOverseasQuoteFresh(
  quote: OverseasFreshnessQuote,
  now = Date.now(),
): boolean {
  const traded = Date.parse(quote.tradeTime)
  const fetched = Date.parse(quote.fetchedAt)
  if (!Number.isFinite(traded) || !Number.isFinite(fetched)) return false
  if (traded > now + OVERSEAS_FUTURE_SKEW_MS) return false
  return now - traded <= OVERSEAS_TRADE_MAX_MS && now - fetched <= OVERSEAS_FETCH_MAX_MS
}

/** 一次分区只取一个时钟，避免同一请求内两轮过滤结果自相矛盾。 */
export function partitionOverseasQuotes<T extends OverseasFreshnessQuote>(
  quotes: readonly T[],
  now = Date.now(),
): { fresh: T[]; stale: T[]; staleSourceIds: string[] } {
  const fresh: T[] = []
  const stale: T[] = []
  for (const quote of quotes) {
    (isOverseasQuoteFresh(quote, now) ? fresh : stale).push(quote)
  }
  const staleSourceIds = [...new Set(
    stale.map((quote) => quote.sourceId).filter((id): id is string => Boolean(id)),
  )]
  return { fresh, stale, staleSourceIds }
}
