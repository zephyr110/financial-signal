'use strict';

// 与 lib/desktop-ui-refresh.ts 的 UI_REFRESH_INTERVALS 保持一致；
// tests/electron/ui-refresh-core.test.js 有漂移断言。
const UI_REFRESH_INTERVALS = ['auto', '30', '60', '300'];
const DEFAULT_UI_REFRESH = Object.freeze({ enabled: true, interval: 'auto' });

/** 配置缺省/损坏时回落默认值，不让手改 config.json 把界面刷新卡死。 */
function normalizeUiRefreshConfig(raw = {}) {
  const interval = UI_REFRESH_INTERVALS.includes(raw.uiRefreshInterval)
    ? raw.uiRefreshInterval
    : DEFAULT_UI_REFRESH.interval;
  return {
    enabled: raw.uiRefreshEnabled !== false,
    interval,
  };
}

/** 只把合法的补丁写回 config；非法间隔抛错给 IPC 转成可读提示。 */
function applyUiRefreshPatch(config = {}, patch = {}) {
  const next = { ...config };
  if (typeof patch.enabled === 'boolean') next.uiRefreshEnabled = patch.enabled;
  if (patch.interval != null) {
    if (!UI_REFRESH_INTERVALS.includes(patch.interval)) {
      throw new Error('界面刷新间隔无效');
    }
    next.uiRefreshInterval = patch.interval;
  }
  return next;
}

module.exports = {
  UI_REFRESH_INTERVALS,
  DEFAULT_UI_REFRESH,
  normalizeUiRefreshConfig,
  applyUiRefreshPatch,
};
