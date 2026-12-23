import { describe, expect, it } from 'vitest'
import { isHumanMemoryKey, memoryActionSummary, memoryTitle } from '@/lib/agent/memory-display'

describe('记忆展示辅助', () => {
  it('中文键直接作为标题，英文编码键改取正文首行概述', () => {
    expect(isHumanMemoryKey('风险偏好')).toBe(true)
    expect(isHumanMemoryKey('ai_pharma_thesis_watch_2026_12')).toBe(false)
    expect(memoryTitle({ key: '风险偏好', value: '偏好低波动' })).toBe('风险偏好')
    expect(memoryTitle({
      key: 'ai_pharma_thesis_watch_2026_12',
      value: '研究笔记（2026-12-23，AI制药与创新药方向，长期观察）：定位——AI制药目前是研发效率辅助提升与主题催化。\n后续观察订单变化。',
    })).toBe('研究笔记（2026-12-23，AI制药与创新药方向，长期观察）')
  })

  it('首行过长截断到 32 字；没有冒号用首行；空值回退到原键', () => {
    const long = memoryTitle({
      key: 'byd_event277_bullish_label_misread',
      value: '研究结论（2026-12-20，事件线索#277「中央财办密集部署2027年经济政策」）：线索重点个股中的「看涨比亚迪」被误读。',
    })
    expect(long).toBe('研究结论（2026-12-20，事件线索#277「中央财办密集部…')
    expect(long.length).toBe(33)
    expect(memoryTitle({ key: 'copper_chain_candidates_2026_12', value: '铜产业链研究候选列表' })).toBe('铜产业链研究候选列表')
    expect(memoryTitle({ key: 'empty_note', value: '   ' })).toBe('empty_note')
  })

  it('待确认动作摘要不露出英文编码键', () => {
    expect(memoryActionSummary({ key: 'risk_pref', value: '偏好低波动  红利资产' })).toBe('记忆：偏好低波动 红利资产')
    expect(memoryActionSummary({ key: '风险偏好', value: '可以承受中等回撤' })).toBe('记忆「风险偏好」：可以承受中等回撤')
  })
})
