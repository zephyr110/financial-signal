/**
 * LLM 偶尔在中文判断里带出英文闸门术语，展示前统一成中文。
 * 只匹配大小写混合写法，避免把内部的 MARKET_RISK_OFF 状态码也替换掉。
 */
export function localizeAgentCopy(text: string): string
export function localizeAgentCopy(text: string | null): string | null
export function localizeAgentCopy(text: string | null): string | null {
  if (!text) return text
  return text
    .replace(/[Rr]isk[\s_-]?[Oo]ff/g, '风险规避')
    .replace(/[Rr]isk[\s_-]?[Oo]n/g, '风险偏好')
}
