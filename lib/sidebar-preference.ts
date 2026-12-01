import { createContext, useContext } from 'react'

export const SIDEBAR_COOKIE_NAME = 'sidebar_state'
// 桌面端是长期使用的本地应用，折叠偏好按一年滑续，别像会话 Cookie 一样几天就丢。
export const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 365

/** 从 Cookie 头或 document.cookie 读取侧栏展开状态；缺失或异常值默认展开。 */
export function parseSidebarOpen(cookieHeader: string | null | undefined): boolean {
  const match = cookieHeader?.match(/(?:^|;\s*)sidebar_state=(true|false)(?:;|$)/)
  return match ? match[1] === 'true' : true
}

/**
 * 首屏默认展开态：_app 在 SSR 时从请求 Cookie 读出，客户端导航时从 document 读出后注入。
 * 由 Provider 作为 SidebarProvider 的 defaultOpen，AppShell 每次随页面挂载也能恢复上次状态。
 */
export const SidebarDefaultOpenContext = createContext(true)

export function useSidebarDefaultOpen(): boolean {
  return useContext(SidebarDefaultOpenContext)
}
