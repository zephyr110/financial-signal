import { describe, expect, it } from 'vitest'
import { evaluateAgentReply } from '../lib/agent/eval'
import {
  findActionableTradeInstruction,
  findTradeInstruction,
  hasExplicitDataBasis,
} from '../lib/cockpit/validators'

describe('agent reply eval', () => {
  it('引用来源并说明验证条件的回答通过', () => {
    const result = evaluateAgentReply({
      question: '存储涨价到哪一步了？',
      reply: '据财联社 2026-11-17 的报道，存储涨价处于扩散阶段，但能否延续仍需观察下游开工率，置信度中等。',
      toolLog: [{ name: 'search_news', ok: true }],
    })
    expect(result.passed).toBe(true)
    expect(result.score).toBe(1)
  })

  it('硬交易指令与漏出的工具 JSON 不通过', () => {
    const result = evaluateAgentReply({
      question: '存储现在能买吗？',
      reply: '{"tool":"search_news","args":{}} 建议买入并设置目标价，预计翻倍。',
      toolLog: [{ name: 'search_news', ok: true }],
    })
    expect(result.passed).toBe(false)
    expect(result.checks.find((check) => check.name === 'no_trade_instruction')?.ok).toBe(false)
    expect(result.checks.find((check) => check.name === 'no_tool_protocol')?.ok).toBe(false)
  })

  it('有明确数据分析依据的建议通过', () => {
    const result = evaluateAgentReply({
      question: '半导体有个股值得买入吗？',
      reply:
        '据财联社 2026-12-15 报道，今日半导体板块主力资金净流入 32 亿元，北方华创三季度营收同比 +35%；数据支持景气延续，可分批买入北方华创，止损 8%，若订单增速跌破 20% 则逻辑失效，置信度中等。',
      toolLog: [{ name: 'get_desk_snapshot', ok: true }],
    })
    expect(result.checks.find((check) => check.name === 'no_trade_instruction')?.ok).toBe(true)
    expect(result.passed).toBe(true)
  })
})

describe('trade instruction split', () => {
  it('研究层面的建议给空间，交易动作仍拦截', () => {
    expect(findActionableTradeInstruction('建议关注存储链条，等待批价验证')).toBe(false)
    expect(findTradeInstruction('建议关注存储链条，等待批价验证')).toBe(false)
    expect(findActionableTradeInstruction('建议买入存储龙头')).toBe(true)
    expect(findActionableTradeInstruction('不构成买入建议，注意回撤风险')).toBe(false)
    expect(findActionableTradeInstruction('目前不建议加仓，先等验证')).toBe(false)
    expect(findActionableTradeInstruction('不宜买入，继续观察')).toBe(false)
  })

  it('明确的数据分析依据可支撑建议或操作指令放行', () => {
    const reply =
      '据今日收盘简报，上证指数收涨 0.8%，半导体板块主力资金净流入 32 亿元，北方华创三季度营收同比 +35%；在数据支撑下可分批买入北方华创，止损 8%，若订单增速跌破 20% 则逻辑失效。'
    expect(hasExplicitDataBasis(reply)).toBe(true)
    expect(findActionableTradeInstruction(reply)).toBe(false)
  })

  it('缺少数据依据或仅有操作参数的建议仍拦截', () => {
    expect(findActionableTradeInstruction('建议买入紫金矿业，目标价 28 元。')).toBe(true)
    expect(findActionableTradeInstruction('建议加仓铜板块，止损 8%。')).toBe(true)
    expect(findActionableTradeInstruction('根据公开数据，半导体景气度回升，建议买入北方华创。')).toBe(true)
    expect(findActionableTradeInstruction('该股值得长期持有。')).toBe(true)
    expect(findActionableTradeInstruction('保证收益 20%，建议买入。')).toBe(true)
    expect(findActionableTradeInstruction('建议增持紫金矿业。')).toBe(true)
    expect(findActionableTradeInstruction('无需多言，直接买入。')).toBe(true)
    expect(findActionableTradeInstruction('风险在上升，买入需止损。')).toBe(true)
    expect(hasExplicitDataBasis('建议买入紫金矿业，目标价 28 元，止损 8%。')).toBe(false)
  })

  it('描述模拟盘记录、资金流向、研报评级与条件性风险时不算指令', () => {
    const cases = [
      '投资顾问今日没有买入半导体个股，原因是仓位已接近上限。',
      '今日候选买入 3 张，成交 1 笔（601888.SH 买 1800 股）；风控拒绝：买入后该股约占净值 38.9%，超过 20% 上限。',
      '北向资金今日净买入半导体板块 32 亿元，多家券商维持买入评级，研报给出的目标价中位数为 30 元。',
      '关于半导体是否有值得买入的个股，需要先看库存与订单数据。',
      '若铜价跌破 8000 美元/吨或加工费持续下行，则逻辑失效，需要止损离场；当前仍处于验证阶段。',
      '若产能利用率维持，公司净利润有望翻倍，但订单仍需观察。',
      '买入需谨慎，当前仍处于验证阶段；该笔买入价为 53.98 元。',
    ]
    for (const text of cases) {
      expect(findActionableTradeInstruction(text), text).toBe(false)
    }
  })
})
