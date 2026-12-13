/** 只接受数字或纯数字字符串：Number() 会把 true/[2]/'0x10' 这类值强转成合法 id。 */
export function parseEntryId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const id = Number(value)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  }
  return null
}
