import { useEffect, useRef } from 'react'
import { useRouter } from 'next/router'
import type { PortfolioView, WatchlistItem } from '@/lib/cockpit/types'
import { livePlan } from '@/lib/cockpit/market-hours'
import { http } from '@/lib/http/client'
import { editableFocused, modalOpen, useDesktopRefresh } from './desktop-refresh'

const POLL_MS = 30_000
/** 卡住一次请求会冻结整个轮询，必须让超时把 checking 放出来。 */
const REQUEST_TIMEOUT_MS = 10_000

/** 价格签名：只有盘中价或行情时间变化才重跑 GSSP，避免每次轮询都整页重取。 */
export function watchlistQuoteSignature(items: WatchlistItem[] | null | undefined): string {
  return (items || [])
    .map((item) => `${item.code}:${item.price ?? ''}:${item.priceAt ?? item.priceDate ?? ''}`)
    .join('|')
}

export function portfolioQuoteSignature(portfolio: PortfolioView | null | undefined): string {
  return (portfolio?.positions || [])
    .map((position) => `${position.code}:${position.price ?? ''}:${position.priceAt ?? position.priceDate ?? ''}`)
    .join('|')
}

/** null 表示响应形状不对，不能当成“列表为空”去刷新。 */
function pickWatchlist(data: unknown): string | null {
  return Array.isArray(data) ? watchlistQuoteSignature(data as WatchlistItem[]) : null
}

function pickPortfolio(data: unknown): string | null {
  return data && typeof data === 'object' ? portfolioQuoteSignature(data as PortfolioView) : null
}

/**
 * 盘中每 30 秒对齐一次服务端快照；签名变化才 replace 重跑 GSSP。
 * 桌面端由全局刷新时钟负责；盘前/午休/收盘后调度器不写快照，也不再轮询。
 */
function useQuoteRefresh(url: string, signature: string, extract: (data: unknown) => string | null) {
  const router = useRouter()
  const { isDesktop } = useDesktopRefresh()
  const latest = useRef(signature)
  const navigating = useRef(false)

  useEffect(() => {
    latest.current = signature
  }, [signature])

  useEffect(() => {
    navigating.current = false
    const routeStart = () => { navigating.current = true }
    const routeEnd = () => { navigating.current = false }
    router.events.on('routeChangeStart', routeStart)
    router.events.on('routeChangeComplete', routeEnd)
    router.events.on('routeChangeError', routeEnd)
    return () => {
      router.events.off('routeChangeStart', routeStart)
      router.events.off('routeChangeComplete', routeEnd)
      router.events.off('routeChangeError', routeEnd)
    }
  }, [router])

  useEffect(() => {
    if (isDesktop) return
    let cancelled = false
    let checking = false

    const tick = async () => {
      if (checking || document.visibilityState !== 'visible') return
      if (livePlan().quoteIntervalMs == null) return
      if (editableFocused() || modalOpen()) return
      checking = true
      try {
        const json = await http.get<{ data?: unknown }>(url, { timeoutMs: REQUEST_TIMEOUT_MS })
        if (cancelled) return
        const next = extract(json.data)
        if (next == null || next === latest.current) return
        // 用户导航进行中再 replace 会取消那次跳转；等下一轮
        if (navigating.current) return
        await router.replace(router.asPath, undefined, { scroll: false })
        // 换页成功才认签名；被取消或失败的 replace 下一轮会重试
        if (!cancelled) latest.current = next
      } catch {
        // 网络抖动交给下一轮
      } finally {
        checking = false
      }
    }

    const timer = window.setInterval(() => { void tick() }, POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void tick()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [isDesktop, url, router, extract])
}

export function WatchlistQuotesRefresh({ signature }: { signature: string }) {
  useQuoteRefresh('/api/cockpit/watchlist', signature, pickWatchlist)
  return null
}

export function PortfolioQuotesRefresh({ signature }: { signature: string }) {
  useQuoteRefresh('/api/cockpit/portfolio', signature, pickPortfolio)
  return null
}
