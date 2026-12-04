import { useEffect, useState } from 'react'
import { Info } from 'lucide-react'
import type { RealtimeQuoteView } from '@/lib/desk/types'
import { sourceDisplayName } from '@/lib/constants'
import { Hint } from '@/components/ui/hint'
import { dateShanghai, formatPrice, formatQuoteAge, formatShortDate, formatTime } from '@/lib/cockpit/format'
import { quoteAgeSeconds, quoteFetchedRecently } from '@/lib/cockpit/quote-age'
import { DeltaValue } from './bits'
import { useDesktopRefresh } from './desktop-refresh'

const POLL_MS = 30_000

function signedPoints(value: number): string {
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}`
}

/** 上证指数盘中快照：首屏用服务端数据，之后每 30 秒对齐一次；延迟如实标注。 */
export default function LiveIndexCard({ initialQuote }: { initialQuote: RealtimeQuoteView | null }) {
  const [quote, setQuote] = useState(initialQuote)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState<number | null>(null)
  const { isDesktop } = useDesktopRefresh()

  useEffect(() => {
    setNow(Date.now())
    const clock = window.setInterval(() => setNow(Date.now()), POLL_MS)
    return () => window.clearInterval(clock)
  }, [])

  // 全局刷新重跑 GSSP 后组件不重挂，需要把新快照同步进本地 state
  useEffect(() => {
    setQuote(initialQuote)
    setFailed(false)
  }, [initialQuote])

  useEffect(() => {
    // 桌面端由全局时钟带来新 props，不再自轮询
    if (isDesktop) return
    let cancelled = false
    let checking = false

    const load = async () => {
      if (checking || document.visibilityState !== 'visible') return
      checking = true
      try {
        const res = await fetch('/api/cockpit/live-index', {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json = await res.json() as { data?: RealtimeQuoteView | null }
        if (!cancelled && json.data) {
          setQuote(json.data)
          setFailed(false)
        }
      } catch {
        if (!cancelled) setFailed(true)
      } finally {
        checking = false
      }
    }

    const timer = window.setInterval(() => { void load() }, POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [isDesktop])

  if (!quote) {
    return (
      <section className="ck-card ck-live-index" aria-label="上证指数盘中快照">
        <div className="ck-live-index-head">
          <span className="ck-live-dot" aria-hidden="true" />
          <h2 className="ck-live-index-title">上证指数</h2>
          <code className="ck-live-index-code">000001.SH</code>
          <span className="ck-live-index-state">暂无快照</span>
        </div>
        <p className="ck-live-index-empty">
          开盘后调度器会自动抓取盘中行情；这里的快照只来自已入库数据，不会用收盘值冒充实时。
        </p>
      </section>
    )
  }

  const fresh = now != null && quoteFetchedRecently(quote.fetchedAt, now)
  const ageSeconds = now != null ? quoteAgeSeconds(quote.tradeTime, now) : null
  const change = quote.previousClose != null ? quote.price - quote.previousClose : null
  const tone = change == null || Math.abs(change) < 0.005 ? 'ck-flat' : change > 0 ? 'ck-up' : 'ck-down'
  const tradeDate = dateShanghai(quote.tradeTime)
  const tradeTime = tradeDate
    ? `${formatShortDate(tradeDate)} ${formatTime(quote.tradeTime)}`
    : '—'
  const ageText = ageSeconds == null ? '行情时间 —' : formatQuoteAge(ageSeconds, fresh)
  const sourceText = `来源 ${sourceDisplayName(quote.sourceId)}`
  const refreshText = isDesktop ? '随界面刷新对齐' : '本地每 30 秒对齐'

  return (
    <section className="ck-card ck-live-index" aria-label="上证指数盘中快照">
      <div className="ck-live-index-head">
        <span className={`ck-live-dot${fresh ? ' is-live' : ''}`} aria-hidden="true" />
        <h2 className="ck-live-index-title">{quote.name || '上证指数'}</h2>
        <code className="ck-live-index-code">{quote.code}</code>
        <span className="ck-live-index-state">{fresh ? '盘中快照' : '最近快照'}</span>
      </div>

      <div className="ck-live-index-main">
        <strong className="ck-live-index-price">{formatPrice(quote.price)}</strong>
        <span className="ck-live-index-change">
          <DeltaValue value={quote.changePct} />
          {change != null && (
            <span className={`ck-live-index-points ${tone}`}>{signedPoints(change)}</span>
          )}
        </span>
      </div>

      <div className="ck-live-index-meta">
        <span>昨收 {formatPrice(quote.previousClose)}</span>
        <span>行情时间 {tradeTime}</span>
        <Hint
          content={(
            <span className="ck-live-index-tip">
              <span>{ageText}</span>
              <span>{sourceText}</span>
              <span>{refreshText}</span>
            </span>
          )}
        >
          <button
            type="button"
            className="ck-live-index-info"
            aria-label={`行情口径：${ageText}；${sourceText}；${refreshText}`}
          >
            <Info aria-hidden="true" />
          </button>
        </Hint>
      </div>

      {failed && (
        <p className="ck-live-index-error" role="status">
          本次刷新失败，上方仍为最近一次快照。
        </p>
      )}
    </section>
  )
}
