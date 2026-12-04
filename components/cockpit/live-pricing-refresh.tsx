import { useEffect, useRef } from 'react'
import { useRouter } from 'next/router'
import type { PortfolioView, WatchlistItem } from '@/lib/cockpit/types'
import { aSharePhase } from '@/lib/cockpit/market-hours'
import { http } from '@/lib/http/client'
import { useDesktopRefresh } from './desktop-refresh'

const POLL_MS = 30_000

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

function pickWatchlist(data: unknown): string {
  return watchlistQuoteSignature(Array.isArray(data) ? data as WatchlistItem[] : null)
}

function pickPortfolio(data: unknown): string {
  return portfolioQuoteSignature(data && typeof data === 'object' ? data as PortfolioView : null)
}

/**
 * 盘中每 30 秒对齐一次服务端快照；签名变化才 replace 重跑 GSSP。
 * 桌面端由全局刷新时钟负责，收盘后不再轮询。
 */
function useQuoteRefresh(url: string, signature: string, extract: (data: unknown) => string) {
  const router = useRouter()
  const { isDesktop } = useDesktopRefresh()
  const latest = useRef(signature)

  useEffect(() => {
    latest.current = signature
  }, [signature])

  useEffect(() => {
    if (isDesktop) return
    let cancelled = false
    let checking = false

    const tick = async () => {
      if (checking || document.visibilityState !== 'visible') return
      if (aSharePhase() === 'closed') return
      checking = true
      try {
        const json = await http.get<{ data?: unknown }>(url)
        if (cancelled) return
        const next = extract(json.data)
        if (next && next !== latest.current) {
          latest.current = next
          await router.replace(router.asPath)
        }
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
