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

  it('把「闸门riskOff=false」这类机器写法换成简洁中文', () => {
    expect(localizeAgentCopy('闸门riskOff=false可用现金小幅加仓'))
      .toBe('闸门转正可用现金小幅加仓')
    expect(localizeAgentCopy('市场闸门 RiskOff = False，保持轻仓'))
      .toBe('市场闸门转正，保持轻仓')
    expect(localizeAgentCopy('闸门风险规避=false'))
      .toBe('闸门转正')
    expect(localizeAgentCopy('闸门riskOff=true，禁止买入'))
      .toBe('闸门触发，禁止买入')
    expect(localizeAgentCopy('riskOff=false 时可小仓位'))
      .toBe('风险规避未触发 时可小仓位')
  })

  it('回归：12/08 计划里泄露的原始句子', () => {
    const raw = '指数站上MA20但仍在MA60下方，单日breadth达93.5%属强修复、中期趋势未确认；闸门riskOff=false可用现金小幅加一只多头排列的半导体龙头，其余保持轻仓防守，不急追高波动主题。'
    expect(localizeAgentCopy(raw)).toContain('闸门转正可用现金小幅加一只多头排列的半导体龙头')
    expect(localizeAgentCopy(raw)).not.toContain('riskOff')
  })

  it('不碰中文原文与内部状态码', () => {
    expect(localizeAgentCopy('趋势偏强，继续观察。')).toBe('趋势偏强，继续观察。')
    expect(localizeAgentCopy('MARKET_RISK_OFF')).toBe('MARKET_RISK_OFF')
    expect(localizeAgentCopy('')).toBe('')
    expect(localizeAgentCopy(null)).toBeNull()
  })
})
