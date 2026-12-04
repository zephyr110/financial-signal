import { useEffect, useState } from 'react'
import { Info } from 'lucide-react'
import type { RealtimeQuoteView } from '@/lib/desk/types'
import { sourceDisplayName } from '@/lib/constants'
import { formatPrice, formatQuoteAge, formatTimeWithDate } from '@/lib/cockpit/format'
import { LIVE_INDICES } from '@/lib/cockpit/live-indices'
import { livePlan } from '@/lib/cockpit/market-hours'
import { quoteAgeSeconds, quoteFetchedRecently } from '@/lib/cockpit/quote-age'
import { Hint } from '@/components/ui/hint'
import { DeltaValue } from './bits'
import { useDesktopRefresh } from './desktop-refresh'

const POLL_MS = 30_000

function signedPoints(value: number): string {
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}`
}

/** 三大指数盘中快照：首屏用服务端数据，之后每 30 秒对齐一次。 */
export default function LiveIndexCard({ initialQuotes }: { initialQuotes: RealtimeQuoteView[] }) {
  const [quotes, setQuotes] = useState(initialQuotes)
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
    setQuotes(initialQuotes)
    setFailed(false)
  }, [initialQuotes])

  useEffect(() => {
    // 桌面端由全局时钟带来新 props，不再自轮询
    if (isDesktop) return
    let cancelled = false
    let checking = false

    const load = async () => {
      if (checking || document.visibilityState !== 'visible') return
      // 盘前/午休/收盘后没有新快照写入，轮询只是空转
      if (livePlan().quoteIntervalMs == null) return
      checking = true
      try {
        const res = await fetch('/api/cockpit/live-index', {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json = await res.json() as { data?: RealtimeQuoteView[] | null }
        // 空数组也是有效结果（如清库后）；沿用旧数据会让“本次刷新失败”永久挂着
        if (!cancelled && Array.isArray(json.data)) {
          setQuotes(json.data)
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

  const byCode = new Map(quotes.map((quote) => [quote.code, quote]))
  const present = quotes.filter((quote) => Number.isFinite(quote.price))
  const fresh = now != null && present.some((quote) => quoteFetchedRecently(quote.fetchedAt, now))
  // 徽标说“盘中快照”必须三格都新鲜；只有一格新时整体只能算最近快照
  const allFresh = present.length > 0 && present.every((quote) => quoteFetchedRecently(quote.fetchedAt, now))
  const latest = present.reduce<RealtimeQuoteView | null>(
    (acc, quote) => (!acc || Date.parse(quote.tradeTime) > Date.parse(acc.tradeTime) ? quote : acc),
    null,
  )
  const ageSeconds = latest && now != null ? quoteAgeSeconds(latest.tradeTime, now) : null
  const sourceNames = [...new Set(present.map((quote) => sourceDisplayName(quote.sourceId)))].join(' / ')
  const ageText = ageSeconds == null ? '行情时间 —' : formatQuoteAge(ageSeconds, fresh)
  const sourceText = sourceNames ? `来源 ${sourceNames}` : '来源 —'
  const refreshText = isDesktop ? '随界面刷新对齐' : '本地每 30 秒对齐'

  return (
    <section className="ck-card ck-live-index" aria-label="指数盘中快照">
      <div className="ck-live-index-head">
        <span className={`ck-live-dot${fresh ? ' is-live' : ''}`} aria-hidden="true" />
        <h2 className="ck-live-index-title">指数快照</h2>
        <span className="ck-live-index-state">
          {present.length === 0 ? '暂无快照' : allFresh ? '盘中快照' : '最近快照'}
        </span>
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

      <div className="ck-live-index-grid">
        {LIVE_INDICES.map(({ code, name }) => {
          const quote = byCode.get(code)
          if (!quote) {
            return (
              <div className="ck-live-index-tile" key={code}>
                <span className="ck-live-index-tile-head">
                  <span className="ck-live-index-tile-name">{name}</span>
                  <code className="ck-live-index-code">{code}</code>
                </span>
                <span className="ck-live-index-tile-empty">暂无快照</span>
              </div>
            )
          }
          const change = quote.previousClose != null ? quote.price - quote.previousClose : null
          const tone = change == null || Math.abs(change) < 0.005 ? 'ck-flat' : change > 0 ? 'ck-up' : 'ck-down'
          return (
            <div className="ck-live-index-tile" key={code}>
              <span className="ck-live-index-tile-head">
                <span className="ck-live-index-tile-name">{quote.name || name}</span>
                <code className="ck-live-index-code">{code}</code>
              </span>
              <span className="ck-live-index-main">
                <strong className="ck-live-index-price">{formatPrice(quote.price)}</strong>
                <span className="ck-live-index-change">
                  <DeltaValue value={quote.changePct} />
                  {change != null && (
                    <span className={`ck-live-index-points ${tone}`}>{signedPoints(change)}</span>
                  )}
                </span>
              </span>
              <span className="ck-live-index-tile-time">行情 {formatTimeWithDate(quote.tradeTime)}</span>
            </div>
          )
        })}
      </div>

      {present.length === 0 && (
        <p className="ck-live-index-empty">
          开盘后调度器会自动抓取盘中行情；这里的快照只来自已入库数据，不会用收盘值冒充实时。
        </p>
      )}

      {failed && (
        <p className="ck-live-index-error" role="status">
          本次刷新失败，上方仍为最近一次快照。
        </p>
      )}
    </section>
  )
}
