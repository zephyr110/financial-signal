/**
 * LLM 偶尔在中文判断里带出英文闸门术语或「字段=值」写法，展示前统一成通顺中文。
 * 只匹配大小写混合写法，避免把内部的 MARKET_RISK_OFF 状态码也替换掉。
 */
export function localizeAgentCopy(text: string): string
export function localizeAgentCopy(text: string | null): string | null
export function localizeAgentCopy(text: string | null): string | null {
  if (!text) return text
  return text
    .replace(/闸门\s*(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)\s*[=:：]\s*(?:[Ff][Aa][Ll][Ss][Ee]|0)/g, '闸门转正')
    .replace(/闸门\s*(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)\s*[=:：]\s*(?:[Tt][Rr][Uu][Ee]|1)/g, '闸门触发')
    .replace(/(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)\s*[=:：]\s*(?:[Ff][Aa][Ll][Ss][Ee]|0)/g, '风险规避未触发')
    .replace(/(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)\s*[=:：]\s*(?:[Tt][Rr][Uu][Ee]|1)/g, '风险规避触发')
    .replace(/[Rr]isk[\s_-]?[Oo]ff/g, '风险规避')
    .replace(/[Rr]isk[\s_-]?[Oo]n/g, '风险偏好')
}
