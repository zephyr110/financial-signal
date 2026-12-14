import { useEffect, useMemo, useState } from 'react'
import Head from 'next/head'
import { useRouter } from 'next/router'
import type { GetServerSideProps } from 'next'
import type { PortfolioView, SourceHealth, WatchlistItem } from '@/lib/cockpit/types'
import { ensureCockpitDemoSeed } from '@/lib/cockpit/demo'
import { getPortfolio, getSourceHealth, getWatchlist } from '@/lib/cockpit/repo'
import { serializable } from '@/lib/cockpit/page-data'
import { groupWatchlistItems, sortWatchlistItems, type WatchlistSort } from '@/lib/cockpit/watchlist-sort'
import { CockpitShell } from '@/components/cockpit/cockpit-shell'
import { PortfolioContent } from '@/components/cockpit/portfolio-content'
import { ViewTabs } from '@/components/cockpit/view-tabs'
import { WatchlistEditor } from '@/components/cockpit/watchlist-editor'
import { WatchlistRow } from '@/components/cockpit/watchlist-row'
import { WatchlistQuotesRefresh, watchlistQuoteSignature } from '@/components/cockpit/live-pricing-refresh'
import { liveQuotesAvailable } from '@/lib/cockpit/live-mode'
import { Disclosure, EmptyState, SectionHeader } from '@/components/cockpit/bits'
import { http } from '@/lib/http/client'

const SORT_OPTIONS: Array<{ value: WatchlistSort; label: string; ariaLabel: string }> = [
  { value: 'default', label: '默认', ariaLabel: '按默认顺序排列' },
  { value: 'change-desc', label: '涨幅榜', ariaLabel: '按涨跌幅从高到低排序' },
  { value: 'change-asc', label: '跌幅榜', ariaLabel: '按涨跌幅从低到高排序' },
]

interface WatchlistProps {
  /** 合并页的两个视图；默认自选。 */
  tab?: 'watchlist' | 'portfolio'
  items: WatchlistItem[]
  portfolio?: PortfolioView | null
  sourceHealth: SourceHealth[]
  /** 部署是否可能有盘中快照；没有时签名永远不会变，不启用轮询。 */
  liveQuotes?: boolean
  loadError?: string
}

/** 快照价可能先于日线到达；补库是否结束要看日线缺口，不能只看价格。 */
function backfillPending(item: WatchlistItem): boolean {
  return (item.price === null || item.sparkline.length === 0)
    && (item.backfill === 'queued' || item.backfill === 'running')
}

/** 补库开始后轮询；任务结束（成功或失败）时重新取服务端数据。 */
function BackfillRefresh({ active }: { active: boolean }) {
  const router = useRouter()
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      void (async () => {
        try {
          const json = await http.get<{ data?: WatchlistItem[] }>('/api/cockpit/watchlist', { timeoutMs: 10_000 })
          if (!(json.data || []).some(backfillPending)) {
            await router.replace(router.asPath, undefined, { scroll: false })
          }
        } catch {
          // 网络抖动交给下一次轮询。
        }
      })()
    }, 5000)
    return () => clearInterval(timer)
  }, [active, router])
  return null
}

/** 从个股页带 #watch-<code> 返回时，滚动到对应自选卡片并短暂高亮。 */
function FocusWatchRow() {
  const router = useRouter()
  useEffect(() => {
    const hash = window.location.hash
    if (!hash.startsWith('#watch-')) return
    const target = document.getElementById(hash.slice(1))
    if (!target) return
    target.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    target.classList.add('is-focus-target')
    const timer = setTimeout(() => target.classList.remove('is-focus-target'), 2400)
    return () => {
      clearTimeout(timer)
      target.classList.remove('is-focus-target')
    }
  }, [router.asPath])
  return null
}

export const getServerSideProps: GetServerSideProps<WatchlistProps> = async (context) => {
  const tabQuery = context.query.tab
  const tab = tabQuery === 'portfolio' || (Array.isArray(tabQuery) && tabQuery.includes('portfolio'))
    ? 'portfolio'
    : 'watchlist'
  try {
    if (process.env.COCKPIT_DEMO === '1') await ensureCockpitDemoSeed()
    const liveQuotes = await liveQuotesAvailable()
    const sourceHealthPromise = getSourceHealth()
    if (tab === 'portfolio') {
      const [portfolio, sourceHealth] = await Promise.all([
        getPortfolio({ live: liveQuotes }),
        sourceHealthPromise,
      ])
      return { props: serializable({ tab, items: [], portfolio, sourceHealth, liveQuotes }) }
    }
    const [items, sourceHealth] = await Promise.all([
      getWatchlist({ live: liveQuotes }),
      sourceHealthPromise,
    ])
    return { props: serializable({ tab, items, portfolio: null, sourceHealth, liveQuotes }) }
  } catch (err) {
    console.error('[watchlist]', err instanceof Error ? err.message : err)
    return {
      props: {
        tab,
        items: [],
        portfolio: null,
        sourceHealth: [],
        loadError: tab === 'portfolio'
          ? '持仓数据暂时不可用，请稍后刷新。'
          : '自选数据暂时不可用，请稍后刷新。',
      },
    }
  }
}

export default function WatchlistPage({
  tab = 'watchlist',
  items,
  portfolio = null,
  sourceHealth,
  liveQuotes = false,
  loadError,
}: WatchlistProps) {
  const router = useRouter()
  const [sort, setSort] = useState<WatchlistSort>('default')
  const [groupByIndustry, setGroupByIndustry] = useState(false)
  const sortedItems = useMemo(() => sortWatchlistItems(items, sort), [items, sort])
  const industryGroups = useMemo(
    () => (groupByIndustry ? groupWatchlistItems(sortedItems) : []),
    [groupByIndustry, sortedItems],
  )
  const sortIndex = Math.max(0, SORT_OPTIONS.findIndex((option) => option.value === sort))
  const isPortfolio = tab === 'portfolio'
  const isDemo = isPortfolio
    ? Boolean(portfolio?.isDemo)
    : items.some((item) => item.source?.id.startsWith('demo-'))
  const backfillActive = items.some(backfillPending)
  const addCode = typeof router.query.add === 'string' ? router.query.add.trim() : ''

  return (
    <>
      <Head>
        <title>自选与持仓 · 财经信号</title>
        <meta name="description" content="个人自选标的、论点状态与持仓暴露" />
      </Head>
      <CockpitShell
        title="自选与持仓"
        eyebrow={isPortfolio ? '持仓账本' : '自选个股'}
        subtitle={isPortfolio
          ? '先看暴露与集中度，再看浮动盈亏。市值按最新价计算（盘中优先实时快照并标注行情时间），缺价持仓不计入。'
          : '只放需要持续验证的个股。价格是事实，论点状态是仍需检验的解释。'}
        isDemo={isDemo}
        sourceHealth={sourceHealth}
        headerAction={(
          <ViewTabs
            label="自选与持仓视图"
            tabs={[
              { href: '/watchlist', label: '自选', current: !isPortfolio },
              { href: '/watchlist?tab=portfolio', label: '持仓', current: isPortfolio },
            ]}
          />
        )}
      >
        {isPortfolio ? (
          <PortfolioContent
            portfolio={portfolio}
            liveQuotes={liveQuotes}
            addCode={addCode}
            loadError={loadError}
          />
        ) : (
          <>
            <BackfillRefresh active={backfillActive} />
            {/* 补库期间已每 5 秒重取；两套轮询同时打同一接口是浪费 */}
            {liveQuotes && !backfillActive && (
              <WatchlistQuotesRefresh signature={watchlistQuoteSignature(items)} />
            )}
            <FocusWatchRow />
            {loadError && <div className="ck-error-banner">{loadError}</div>}

            <Disclosure title="添加自选个股" hint="加入后自动排队补齐行情" headingLevel={2}>
              <WatchlistEditor />
            </Disclosure>

            <section className="ck-section" aria-labelledby="watchlist-title">
              <SectionHeader
                id="watchlist-title"
                title={loadError ? '自选个股' : `${items.length} 只自选个股`}
                detail="按最新价展示：盘中优先实时快照并标注行情时间，其余用最近收盘价；点击整行展开证据，或进入完整个股页。"
                actionClassName="ck-section-action-plain"
                action={items.length > 1 || groupByIndustry ? (
                  <div className="ck-watch-tools">
                    <div className="ck-watch-sort" role="group" aria-label="自选个股排序">
                      <span className="ck-watch-sort-label" aria-hidden="true">排序</span>
                      <div className="ck-segmented">
                        <span
                          className="ck-segmented-thumb"
                          aria-hidden="true"
                          style={{
                            // 滑块宽度跟随选项数，新增排序项时不会停在 1/3 处
                            width: `calc((100% - 4px) / ${SORT_OPTIONS.length})`,
                            transform: `translateX(${sortIndex * 100}%)`,
                          }}
                        />
                        {SORT_OPTIONS.map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            className="ck-segmented-item"
                            aria-pressed={sort === option.value}
                            aria-label={option.ariaLabel}
                            onClick={() => setSort(option.value)}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="ck-watch-sort" role="group" aria-label="自选个股分组">
                      <span className="ck-watch-sort-label" aria-hidden="true">分组</span>
                      <div className="ck-segmented">
                        <span
                          className="ck-segmented-thumb"
                          aria-hidden="true"
                          style={{
                            width: 'calc((100% - 4px) / 2)',
                            transform: `translateX(${groupByIndustry ? 100 : 0}%)`,
                          }}
                        />
                        <button
                          type="button"
                          className="ck-segmented-item"
                          aria-pressed={!groupByIndustry}
                          aria-label="平铺展示，不分组"
                          onClick={() => setGroupByIndustry(false)}
                        >
                          列表
                        </button>
                        <button
                          type="button"
                          className="ck-segmented-item"
                          aria-pressed={groupByIndustry}
                          aria-label="按行业板块分组"
                          onClick={() => setGroupByIndustry(true)}
                        >
                          行业
                        </button>
                      </div>
                    </div>
                  </div>
                ) : undefined}
              />
              {loadError ? null : items.length === 0 ? (
                <EmptyState title="还没有自选个股">
                  展开上方“添加自选个股”登记代码。加入后不会自动生成价格或结论，需等行情与公告入库。
                </EmptyState>
              ) : groupByIndustry ? (
                <div className="ck-watch-groups">
                  {industryGroups.map((group, index) => (
                    <section
                      className="ck-watch-group"
                      key={group.industry}
                      aria-labelledby={`watch-group-title-${index}`}
                    >
                      <div className="ck-watch-group-head">
                        <h3 className="ck-watch-group-title" id={`watch-group-title-${index}`}>
                          {group.industry}
                        </h3>
                        <span className="ck-watch-group-count">{group.items.length} 只</span>
                      </div>
                      <div className="ck-card ck-list-stack">
                        {group.items.map((item) => (
                          <WatchlistRow item={item} key={item.code} />
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              ) : (
                <div className="ck-card ck-list-stack">
                  {sortedItems.map((item) => (
                    <WatchlistRow item={item} key={item.code} />
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </CockpitShell>
    </>
  )
}
