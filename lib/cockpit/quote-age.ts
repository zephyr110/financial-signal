/** 行情新鲜度共用口径：年龄按 tradeTime 算，抓取时间只证明“拉到过”。 */
export const FRESH_QUOTE_MS = 2 * 60_000

function toMs(value: string | null | undefined): number | null {
  if (!value) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

/** 行情时间距 now 的秒数；tradeTime 非法时返回 null，调用方必须显示“—”。 */
export function quoteAgeSeconds(
  tradeTime: string | null | undefined,
  now: number = Date.now(),
): number | null {
  const ms = toMs(tradeTime)
  return ms == null ? null : Math.max(0, (now - ms) / 1000)
}

/** fetchedAt 落在新鲜窗口内；只用于选择“延迟/最近快照”措辞。 */
export function quoteFetchedRecently(
  fetchedAt: string | null | undefined,
  now: number = Date.now(),
): boolean {
  const ms = toMs(fetchedAt)
  return ms != null && now - ms < FRESH_QUOTE_MS
}
