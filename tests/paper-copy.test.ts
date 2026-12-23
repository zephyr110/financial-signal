import { describe, expect, it } from 'vitest'
import { localizeAgentCopy } from '../lib/paper/copy'
import { agentAttemptFailureLabel, agentFailureLabel, reasonLabel } from '../lib/paper/labels'

/** LLM 自由文本里的英文风控术语在展示前统一成中文，且不出现「闸门」这种比喻。 */
describe('localizeAgentCopy', () => {
  it('把 riskOff / risk-on 等写法换成中文术语', () => {
    expect(localizeAgentCopy('riskOff刚转正不追高波动主题。'))
      .toBe('风险规避刚转正不追高波动主题。')
    expect(localizeAgentCopy('Risk-off 环境下减仓'))
      .toBe('风险规避 环境下减仓')
    expect(localizeAgentCopy('risk_off 与 risk on 都要谨慎'))
      .toBe('风险规避 与 风险偏好 都要谨慎')
  })

  it('把「闸门riskOff=false」这类机器写法换成「买入条件」', () => {
    expect(localizeAgentCopy('闸门riskOff=false可用现金小幅加仓'))
      .toBe('买入条件已满足可用现金小幅加仓')
    expect(localizeAgentCopy('市场闸门 RiskOff = False，保持轻仓'))
      .toBe('市场买入条件已满足，保持轻仓')
    expect(localizeAgentCopy('闸门风险规避=false'))
      .toBe('买入条件已满足')
    expect(localizeAgentCopy('闸门riskOff=true，禁止买入'))
      .toBe('买入条件不足，禁止买入')
    expect(localizeAgentCopy('riskOff=false 时可小仓位'))
      .toBe('买入条件已满足 时可小仓位')
  })

  it('把存量文案里的「闸门」也换成通顺说法', () => {
    expect(localizeAgentCopy('等待闸门转正再评估'))
      .toBe('等待买入条件恢复再评估')
    expect(localizeAgentCopy('但闸门riskOff（缺少趋势数据），禁止买入；等待闸门转正再评估。'))
      .toBe('但买入条件不足（缺少趋势数据），禁止买入；等待买入条件恢复再评估。')
    expect(localizeAgentCopy('市场闸门：上涨家数占比 32% 低于 45%'))
      .toBe('买入条件：上涨家数占比 32% 低于 45%')
  })

  it('回归：12/08 计划里泄露的原始句子', () => {
    const raw = '指数站上MA20但仍在MA60下方，单日breadth达93.5%属强修复、中期趋势未确认；闸门riskOff=false可用现金小幅加一只多头排列的半导体龙头，其余保持轻仓防守，不急追高波动主题。'
    expect(localizeAgentCopy(raw)).toContain('买入条件已满足可用现金小幅加一只多头排列的半导体龙头')
    expect(localizeAgentCopy(raw)).not.toContain('riskOff')
    expect(localizeAgentCopy(raw)).not.toContain('闸门')
  })

  it('不碰中文原文与内部状态码', () => {
    expect(localizeAgentCopy('趋势偏强，继续观察。')).toBe('趋势偏强，继续观察。')
    expect(localizeAgentCopy('MARKET_RISK_OFF')).toBe('MARKET_RISK_OFF')
    expect(localizeAgentCopy('')).toBe('')
    expect(localizeAgentCopy(null)).toBeNull()
  })
})

describe('paper labels', () => {
  it('决策未成交与停牌原因码都翻成中文', () => {
    expect(reasonLabel('CONVICTION_BELOW_POLICY')).toBe('置信度低于门槛')
    expect(reasonLabel('LEDGER_MISMATCH')).toBe('账本不一致，账户已停牌核查')
    expect(reasonLabel('ORDER_REJECTED')).toBe('委托被拒')
    expect(reasonLabel('risk_blocked')).toBe('风控拦截')
  })

  it('计划失败码给出一句可读原因，尝试报错区分截断/超时/坏 JSON', () => {
    expect(agentFailureLabel('LLM_INVALID_OUTPUT')).toBe('模型输出不完整，本次未生成计划')
    expect(agentFailureLabel('LLM_TIMEOUT')).toBe('模型响应超时，本次未生成计划')
    expect(agentFailureLabel(null)).toBe('其他原因，本次未生成计划')
    expect(agentAttemptFailureLabel('模型输出被截断：达到输出长度上限（Unexpected end of JSON input）'))
      .toBe('模型输出被截断')
    expect(agentAttemptFailureLabel('模型请求超时（300 秒）')).toBe('模型响应超时')
    expect(agentAttemptFailureLabel('LLM API 503: overloaded')).toBe('模型服务不可用')
    expect(agentAttemptFailureLabel('Unexpected end of JSON input')).toBe('模型输出不完整')
    expect(agentAttemptFailureLabel('输出不是 JSON 对象')).toBe('模型输出不完整')
    expect(agentAttemptFailureLabel('缺少 marketView')).toBe('模型输出未通过校验')
  })
})
