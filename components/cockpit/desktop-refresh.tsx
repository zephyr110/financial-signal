'use client'

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/router'
import {
  DEFAULT_UI_REFRESH,
  UI_REFRESH_CHANGED_EVENT,
  normalizeUiRefreshConfig,
  uiRefreshIntervalMs,
  type UiRefreshConfig,
} from '@/lib/desktop-ui-refresh'

interface DesktopRefreshState {
  /** 只有真正带 preload 桥的桌面壳才参与；浏览器端保持原刷新逻辑。 */
  isDesktop: boolean
  /** 每个刷新拍自增，desk 等自管数据的页面据此重载。 */
  tick: number
}

const DESKTOP_OFF: DesktopRefreshState = { isDesktop: false, tick: 0 }
const DesktopRefreshContext = createContext<DesktopRefreshState>(DESKTOP_OFF)

export function useDesktopRefresh(): DesktopRefreshState {
  return useContext(DesktopRefreshContext)
}

interface DesktopBridge {
  getUiRefresh?: () => Promise<{ ok?: boolean; enabled?: boolean; interval?: string }>
}

declare global {
  interface Window {
    desktop?: DesktopBridge
  }
}

export function editableFocused(): boolean {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return false
  return active.isContentEditable
    || active.tagName === 'INPUT'
    || active.tagName === 'TEXTAREA'
    || active.tagName === 'SELECT'
}

/** 弹窗/抽屉打开时不打断输入；base-ui 关闭后会卸载内容，存在即代表打开。 */
export function modalOpen(): boolean {
  return Boolean(document.querySelector('[data-slot="dialog-content"], [data-slot="sheet-content"]'))
}

/** desk 用 tick 直接重载快照；agent 问答是会话流（研究 tab 例外）；login 没有数据面板。 */
function skipsPageRefresh(pathname: string, asPath: string): boolean {
  if (pathname === '/login' || pathname === '/desk') return true
  if (pathname.startsWith('/agent')) return !/(?:[?&])tab=research(?:&|$)/.test(asPath)
  return false
}

/**
 * 桌面端全局刷新时钟：每分钟（盘中）/ 5 分钟（其余）重跑一次当前页 GSSP，
 * 让持仓、自选、个股与简报读取同一时刻的本地库快照，避免面板间数据错拍。
 */
export function DesktopRefreshProvider({ children }: { children: ReactNode }) {
  const router = useRouter()
  const [isDesktop, setIsDesktop] = useState(false)
  const [config, setConfig] = useState<UiRefreshConfig>(DEFAULT_UI_REFRESH)
  const [tick, setTick] = useState(0)
  const configRef = useRef(config)
  configRef.current = config
  const routerRef = useRef(router)
  routerRef.current = router

  useEffect(() => {
    const bridge = typeof window === 'undefined' ? undefined : window.desktop
    if (!bridge?.getUiRefresh) return
    setIsDesktop(true)
    let cancelled = false
    bridge.getUiRefresh()
      .then((result) => {
        if (!cancelled && result?.ok) setConfig(normalizeUiRefreshConfig(result))
      })
      .catch(() => {})
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail
      if (detail) setConfig(normalizeUiRefreshConfig(detail))
    }
    window.addEventListener(UI_REFRESH_CHANGED_EVENT, onChanged)
    return () => {
      cancelled = true
      window.removeEventListener(UI_REFRESH_CHANGED_EVENT, onChanged)
    }
  }, [])

  useEffect(() => {
    if (!isDesktop || !config.enabled) return
    let cancelled = false
    let timer: number | null = null
    let replacing = false
    let navigating = false
    let lastBeatAt = 0
    // 用户导航进行中再 replace 会让 Next 取消那次跳转，等它落地
    const routeStart = () => { navigating = true }
    const routeEnd = () => { navigating = false }
    const events = routerRef.current.events
    events?.on('routeChangeStart', routeStart)
    events?.on('routeChangeComplete', routeEnd)
    events?.on('routeChangeError', routeEnd)

    const runOnce = () => {
      if (cancelled) return
      if (document.visibilityState !== 'visible' || editableFocused() || modalOpen()) return
      lastBeatAt = Date.now()
      setTick((value) => value + 1)
      if (replacing || navigating || skipsPageRefresh(routerRef.current.pathname, routerRef.current.asPath)) return
      replacing = true
      Promise.resolve()
        .then(() => routerRef.current.replace(routerRef.current.asPath, undefined, { scroll: false }))
        .catch(() => {
          // 本轮失败不打扰当前页面，下一拍再对齐
        })
        .finally(() => {
          replacing = false
        })
    }

    const schedule = () => {
      const delay = uiRefreshIntervalMs(configRef.current)
      if (delay == null) return
      timer = window.setTimeout(() => {
        runOnce()
        schedule()
      }, delay)
    }

    // 切回应用时先补一拍，避免后台期间留下的旧快照继续显示；
    // 离开不足 10 秒就切回不补拍，免得频繁切换反复重读本地库
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || cancelled) return
      if (timer != null) window.clearTimeout(timer)
      if (Date.now() - lastBeatAt >= 10_000) runOnce()
      schedule()
    }

    document.addEventListener('visibilitychange', onVisible)
    schedule()
    return () => {
      cancelled = true
      if (timer != null) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      events?.off('routeChangeStart', routeStart)
      events?.off('routeChangeComplete', routeEnd)
      events?.off('routeChangeError', routeEnd)
    }
  }, [isDesktop, config.enabled, config.interval])

  return (
    <DesktopRefreshContext.Provider value={{ isDesktop, tick }}>
      {children}
    </DesktopRefreshContext.Provider>
  )
}
