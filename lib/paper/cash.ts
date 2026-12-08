/**
 * 模拟盘本金：创建与重置共用同一组范围与元→分解析，避免两处校验漂移。
 * 金额一律以整数分存储；UI 输入以元为单位，最多两位小数。
 */

export const PAPER_CASH_MIN_CENTS = 1_000_000 // ¥10,000
export const PAPER_CASH_MAX_CENTS = 1_000_000_000 // ¥10,000,000
export const DEFAULT_PAPER_CASH_CENTS = 20_000_000 // ¥200,000

const YUAN_PATTERN = /^(\d+)(?:\.(\d{1,2}))?$/

/** 元字符串 → 整数分；忽略空白与千分位逗号，非法或超出安全整数返回 null。 */
export function yuanToCents(input: string): number | null {
  const match = YUAN_PATTERN.exec(input.replace(/[\s,]/g, ''))
  if (!match) return null
  const fraction = (match[2] ?? '').padEnd(2, '0')
  const cents = Number(match[1]) * 100 + Number(fraction)
  return Number.isSafeInteger(cents) ? cents : null
}

/** 分 → 元输入值（整元不带小数，其余保留两位）。 */
export function centsToYuanInput(cents: number): string {
  if (!Number.isSafeInteger(cents)) return ''
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2)
}

/** 金额是否可用于实验；合法返回 null，否则返回给用户看的错误文案。 */
export function paperCashError(cents: number | null): string | null {
  if (cents === null || !Number.isSafeInteger(cents)) return '请输入有效金额（最多两位小数）'
  if (cents < PAPER_CASH_MIN_CENTS || cents > PAPER_CASH_MAX_CENTS) {
    return '初始资金须在 ¥10,000 至 ¥10,000,000 之间'
  }
  return null
}
