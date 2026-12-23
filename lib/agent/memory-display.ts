/** 记忆展示辅助（客户端安全，不引数据库）：英文编码键不上界面，用中文标题代替。 */

const CJK_RE = /[一-鿿]/

/** 人工写的中文键直接可用；研究助手生成的英文编码键只当内部存储键。 */
export function isHumanMemoryKey(key: string): boolean {
  return CJK_RE.test(key)
}

/** 列表标题：中文键用键名；英文编码键取正文首行冒号前那段，没有就用首行。 */
export function memoryTitle(memory: { key: string; value: string }): string {
  const key = memory.key.trim()
  if (isHumanMemoryKey(key)) return key
  const firstLine = memory.value.trim().split(/\r?\n/)[0]?.trim() ?? ''
  if (!firstLine) return key
  const head = firstLine.split(/[：:]/)[0]?.trim() ?? ''
  const title = head.length >= 2 ? head : firstLine
  return title.length > 32 ? `${title.slice(0, 32)}…` : title
}

/** 待确认动作里的记忆提案摘要：英文编码键不露出，正文本身已是中文概述。 */
export function memoryActionSummary(payload: { key?: unknown; value?: unknown }): string {
  const key = String(payload.key ?? '').trim()
  const value = String(payload.value ?? '').replace(/\s+/g, ' ').trim()
  const head = value.slice(0, 60)
  return isHumanMemoryKey(key) ? `记忆「${key}」：${head}` : `记忆：${head}`
}
