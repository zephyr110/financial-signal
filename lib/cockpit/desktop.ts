/** 本地库不受 Turso 免费额度限制，桌面端才开启盘中价与页面自动刷新。 */
export function isDesktopMode(): boolean {
  return process.env.DESKTOP_MODE === '1'
}
