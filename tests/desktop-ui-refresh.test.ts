import { describe, it, expect } from 'vitest'
import {
  DEFAULT_UI_REFRESH,
  normalizeUiRefreshConfig,
  uiRefreshIntervalMs,
} from '../lib/desktop-ui-refresh'

// 2026-12-03 是周四；只用固定时刻，测试不随运行时间漂移
const shanghai = (hhmm: string) => new Date(`2026-12-03T${hhmm}:00+08:00`)

describe('uiRefreshIntervalMs', () => {
  it('跟随行情：盘中 1 分钟，其余时段 5 分钟', () => {
    const auto = { enabled: true, interval: 'auto' as const }
    expect(uiRefreshIntervalMs(auto, shanghai('10:00'))).toBe(60_000)
    expect(uiRefreshIntervalMs(auto, shanghai('14:00'))).toBe(60_000)
    expect(uiRefreshIntervalMs(auto, shanghai('09:00'))).toBe(300_000)
    expect(uiRefreshIntervalMs(auto, shanghai('12:00'))).toBe(300_000)
    expect(uiRefreshIntervalMs(auto, shanghai('15:30'))).toBe(300_000)
    expect(uiRefreshIntervalMs(auto, shanghai('20:00'))).toBe(300_000)
  })

  it('周末按休市节拍', () => {
    const auto = { enabled: true, interval: 'auto' as const }
    expect(uiRefreshIntervalMs(auto, new Date('2026-12-05T10:00:00+08:00'))).toBe(300_000)
  })

  it('自动挡的长空档截断到最近的时段边界', () => {
    const auto = { enabled: true, interval: 'auto' as const }
    const at = (time: string) => new Date(`2026-12-03T${time}+08:00`)
    // 盘前/午休/收盘前的长间隔不能把开盘后的提速拖晚一整拍
    expect(uiRefreshIntervalMs(auto, at('09:29:50'))).toBe(10_000)
    expect(uiRefreshIntervalMs(auto, at('11:29:10'))).toBe(50_000)
    expect(uiRefreshIntervalMs(auto, at('12:59:30'))).toBe(30_000)
    expect(uiRefreshIntervalMs(auto, at('14:59:50'))).toBe(10_000)
    // 边界外仍按固定节拍
    expect(uiRefreshIntervalMs(auto, at('13:00:10'))).toBe(60_000)
  })

  it('固定间隔按配置换算', () => {
    expect(uiRefreshIntervalMs({ enabled: true, interval: '30' })).toBe(30_000)
    expect(uiRefreshIntervalMs({ enabled: true, interval: '60' })).toBe(60_000)
    expect(uiRefreshIntervalMs({ enabled: true, interval: '300' })).toBe(300_000)
  })

  it('暂停时不调度', () => {
    expect(uiRefreshIntervalMs({ enabled: false, interval: '30' })).toBeNull()
    expect(uiRefreshIntervalMs({ enabled: false, interval: 'auto' })).toBeNull()
  })
})

describe('normalizeUiRefreshConfig', () => {
  it('损坏或缺失的配置回落默认值', () => {
    expect(normalizeUiRefreshConfig(undefined)).toEqual(DEFAULT_UI_REFRESH)
    expect(normalizeUiRefreshConfig({})).toEqual(DEFAULT_UI_REFRESH)
    expect(normalizeUiRefreshConfig({ enabled: 'yes', interval: '15' })).toEqual(DEFAULT_UI_REFRESH)
  })

  it('合法的暂停状态与间隔被保留', () => {
    expect(normalizeUiRefreshConfig({ enabled: false, interval: '300' }))
      .toEqual({ enabled: false, interval: '300' })
  })
})
