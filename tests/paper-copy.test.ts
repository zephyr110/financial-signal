import { describe, expect, it } from 'vitest'
import { localizeAgentCopy } from '../lib/paper/copy'

/** LLM 自由文本里的英文闸门术语在展示前统一成中文。 */
describe('localizeAgentCopy', () => {
  it('把 riskOff / risk-on 等写法换成中文术语', () => {
    expect(localizeAgentCopy('riskOff刚转正不追高波动主题。'))
      .toBe('风险规避刚转正不追高波动主题。')
    expect(localizeAgentCopy('Risk-off 环境下减仓'))
      .toBe('风险规避 环境下减仓')
    expect(localizeAgentCopy('risk_off 与 risk on 都要谨慎'))
      .toBe('风险规避 与 风险偏好 都要谨慎')
  })

  it('不碰中文原文与内部状态码', () => {
    expect(localizeAgentCopy('趋势偏强，继续观察。')).toBe('趋势偏强，继续观察。')
    expect(localizeAgentCopy('MARKET_RISK_OFF')).toBe('MARKET_RISK_OFF')
    expect(localizeAgentCopy('')).toBe('')
    expect(localizeAgentCopy(null)).toBeNull()
  })
})
