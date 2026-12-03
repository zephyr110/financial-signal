import { describe, it, expect } from 'vitest'
import {
  UI_REFRESH_INTERVALS,
  DEFAULT_UI_REFRESH,
  normalizeUiRefreshConfig,
  applyUiRefreshPatch,
} from '../../electron/ui-refresh-core'

describe('界面刷新选项与 web 侧保持一致', () => {
  it('间隔与默认值不漂移', async () => {
    const web = await import('../../lib/desktop-ui-refresh')
    expect(UI_REFRESH_INTERVALS).toEqual([...web.UI_REFRESH_INTERVALS])
    expect(DEFAULT_UI_REFRESH).toEqual(web.DEFAULT_UI_REFRESH)
  })
})

describe('normalizeUiRefreshConfig', () => {
  it('缺省与损坏值回落到默认开启', () => {
    expect(normalizeUiRefreshConfig()).toEqual({ enabled: true, interval: 'auto' })
    expect(normalizeUiRefreshConfig({ uiRefreshEnabled: false, uiRefreshInterval: '999' }))
      .toEqual({ enabled: false, interval: 'auto' })
  })
})

describe('applyUiRefreshPatch', () => {
  it('只写入合法补丁并保留其他键', () => {
    const next = applyUiRefreshPatch({ schedulerEnabled: true }, { enabled: false, interval: '60' })
    expect(next).toEqual({ schedulerEnabled: true, uiRefreshEnabled: false, uiRefreshInterval: '60' })
  })

  it('非法间隔抛可读错误', () => {
    expect(() => applyUiRefreshPatch({}, { interval: '15' })).toThrow('界面刷新间隔无效')
  })
})
