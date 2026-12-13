import type { WatchlistItem } from './types'

export type WatchlistSort = 'default' | 'change-desc' | 'change-asc'

/**
 * 按涨跌幅排序；待入库/停牌标的没有涨跌幅，升降序都排在最后。
 */
export function sortWatchlistItems(items: WatchlistItem[], sort: WatchlistSort): WatchlistItem[] {
  if (sort === 'default') return items
  const direction = sort === 'change-desc' ? -1 : 1
  return [...items].sort((a, b) => {
    if (a.changePct == null && b.changePct == null) return 0
    if (a.changePct == null) return 1
    if (b.changePct == null) return -1
    return (a.changePct - b.changePct) * direction
  })
}

export interface WatchlistGroup {
  industry: string
  items: WatchlistItem[]
}

export const UNCATEGORIZED_INDUSTRY = '未分类'

/**
 * 按行业分组，组内保持传入顺序（调用方先排序）。
 * 组顺序按数量降序、行业名升序；“未分类”始终垫底。
 */
export function groupWatchlistItems(items: WatchlistItem[]): WatchlistGroup[] {
  const groups = new Map<string, WatchlistItem[]>()
  for (const item of items) {
    const industry = item.industry?.trim() || UNCATEGORIZED_INDUSTRY
    const list = groups.get(industry)
    if (list) list.push(item)
    else groups.set(industry, [item])
  }
  return [...groups.entries()]
    .map(([industry, list]) => ({ industry, items: list }))
    .sort((a, b) => {
      if (a.industry === UNCATEGORIZED_INDUSTRY) return 1
      if (b.industry === UNCATEGORIZED_INDUSTRY) return -1
      return b.items.length - a.items.length
        || a.industry.localeCompare(b.industry, 'zh-Hans-CN')
    })
}
