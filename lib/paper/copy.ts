/**
 * LLM 偶尔在中文判断里带出英文风控术语或「字段=值」写法，展示前统一成通顺中文。
 * 「闸门」太像比喻，用户可见处一律改叫「买入条件」；只匹配大小写混合写法，
 * 避免把内部的 MARKET_RISK_OFF 状态码也替换掉。
 */
export function localizeAgentCopy(text: string): string
export function localizeAgentCopy(text: string | null): string | null
export function localizeAgentCopy(text: string | null): string | null {
  if (!text) return text
  return text
    .replace(/闸门\s*(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)\s*[=:：]\s*(?:[Ff][Aa][Ll][Ss][Ee]|0)/g, '买入条件已满足')
    .replace(/闸门\s*(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)\s*[=:：]\s*(?:[Tt][Rr][Uu][Ee]|1)/g, '买入条件不足')
    .replace(/闸门\s*转正/g, '买入条件恢复')
    .replace(/闸门\s*(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)/g, '买入条件不足')
    .replace(/(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)\s*[=:：]\s*(?:[Ff][Aa][Ll][Ss][Ee]|0)/g, '买入条件已满足')
    .replace(/(?:[Rr]isk[\s_-]?[Oo]ff|风险规避)\s*[=:：]\s*(?:[Tt][Rr][Uu][Ee]|1)/g, '买入条件不足')
    .replace(/市场闸门/g, '买入条件')
    .replace(/闸门/g, '买入条件')
    .replace(/[Rr]isk[\s_-]?[Oo]ff/g, '风险规避')
    .replace(/[Rr]isk[\s_-]?[Oo]n/g, '风险偏好')
}
