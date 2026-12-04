/** 今日面板与实时调度共用的三大指数；顺序即展示顺序。 */
export const LIVE_INDICES = [
  { code: '000001.SH', name: '上证指数' },
  { code: '399001.SZ', name: '深证成指' },
  { code: '399006.SZ', name: '创业板指' },
] as const

export const LIVE_INDEX_CODES = LIVE_INDICES.map((item) => item.code)
