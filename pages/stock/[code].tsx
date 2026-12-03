import Head from 'next/head'
import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'
import type { GetServerSideProps } from 'next'
import type { SourceHealth, StockDetail } from '@/lib/cockpit/types'
import { formatDateCn, formatPrice, formatTimeWithDate } from '@/lib/cockpit/format'
import { watchAnchorId } from '@/lib/cockpit/anchor'
import { ensureCockpitDemoSeed } from '@/lib/cockpit/demo'
import { isDesktopMode } from '@/lib/cockpit/desktop'
import { getSourceHealth, getStockDetail } from '@/lib/cockpit/repo'
import { serializable } from '@/lib/cockpit/page-data'
import { CockpitShell } from '@/components/cockpit/cockpit-shell'
import { EvidenceSpine } from '@/components/cockpit/evidence-spine'
import { DocumentList } from '@/components/cockpit/document-list'
import { ThesisCard } from '@/components/cockpit/thesis-card'
import { buttonVariants } from '@/components/ui/button'
import {
  DeltaValue,
  EmptyState,
  SectionHeader,
  SectionLink,
  Sparkline,
} from '@/components/cockpit/bits'

interface StockProps {
  code: string
  detail: StockDetail | null
  sourceHealth: SourceHealth[]
  loadError?: string
}

export const getServerSideProps: GetServerSideProps<StockProps> = async (context) => {
  const raw = context.params?.code
  const code = Array.isArray(raw) ? raw[0] : raw || ''
  try {
    if (process.env.COCKPIT_DEMO === '1') await ensureCockpitDemoSeed()
    const [detail, sourceHealth] = await Promise.all([
      getStockDetail(code, { live: isDesktopMode() }),
      getSourceHealth(),
    ])
    return { props: serializable({ code, detail, sourceHealth }) }
  } catch (err) {
    console.error('[stock]', err instanceof Error ? err.message : err)
    return {
      props: {
        code,
        detail: null,
        sourceHealth: [],
        loadError: '个股数据暂时不可用，请稍后刷新。',
      },
    }
  }
}

export default function StockPage({ code, detail, sourceHealth, loadError }: StockProps) {
  if (!detail) {
    return (
      <>
        <Head>
          <title>个股证据 · 财经信号</title>
        </Head>
        <CockpitShell
          title="个股证据"
          eyebrow={code || '未识别代码'}
          subtitle="没有找到这个标的的行情或档案。"
          sourceHealth={sourceHealth}
        >
          {loadError && <div className="ck-error-banner">{loadError}</div>}
          <EmptyState
            title="这个标的还没有入库"
            actions={(
              <>
                <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/watchlist">返回自选</Link>
                <Link className={buttonVariants({ size: 'sm' })} href="/tasks">发起个股深挖</Link>
              </>
            )}
          >
            个股页只展示已有行情与文档的标的。可在任务中心按代码发起深挖，或等待行情入库。
          </EmptyState>
        </CockpitShell>
      </>
    )
  }

  const lastBar = detail.bars[detail.bars.length - 1]
  const closes = detail.bars.map((bar) => bar.close)
  const hasBars = closes.length > 0
  const low = hasBars ? Math.min(...closes) : null
  const high = hasBars ? Math.max(...closes) : null
  const recent = detail.bars.slice(-10).reverse()
  // 盘中快照覆盖价格时，页头与页脚的来源也要跟着换成快照来源
  const priceSource = detail.priceSource
  const source = priceSource ?? detail.evidence.find((item) => item.source)?.source

  return (
    <>
      <Head>
        <title>{detail.name} · 财经信号</title>
        <meta name="description" content={`${detail.name} ${detail.code} 个股证据与研究论点`} />
      </Head>
      <CockpitShell
        title={detail.name}
        eyebrow={`${detail.code} · ${detail.exchange}`}
        subtitle={priceSource
          ? `${detail.industry} · 盘中快照 ${formatTimeWithDate(detail.asOf)} · 来源 ${priceSource.name}`
          : `${detail.industry} · ${lastBar ? `行情截至 ${formatDateCn(lastBar.date)}` : '暂无行情日期'}${source ? ` · 来源 ${source.name}` : ''}`}
        asOf={detail.asOf}
        isDemo={detail.isDemo}
        sourceHealth={sourceHealth}
      >
        {/* 回到自选面板并定位到这只个股的卡片（自选页按 hash 滚动高亮） */}
        <nav className="ck-stock-back" aria-label="返回导航">
          <Link
            className={buttonVariants({ variant: 'ghost', size: 'sm' })}
            href={`/watchlist#${watchAnchorId(detail.code)}`}
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            返回自选
          </Link>
        </nav>
        <article className="ck-card ck-stock-hero" aria-labelledby="stock-quote-title">
          {/* 页头已经是大号名称，卡片不再重复；保留读屏标题维持文章语义。 */}
          <h2 className="ck-sr-only" id="stock-quote-title">{detail.name}最新行情</h2>
          <div className="ck-stock-head">
            <div className="ck-stock-id">
              <span className="ck-stock-code">{detail.code}</span>
              <div className="ck-stock-meta">
                <span>{detail.exchange}</span>
                <span className="ck-sep">·</span>
                <span>{detail.industry}</span>
                {lastBar && (
                  <>
                    <span className="ck-sep">·</span>
                    <span>最近交易日 {lastBar.date}</span>
                  </>
                )}
              </div>
            </div>
            <div className="ck-stock-price">
              <strong>{formatPrice(detail.price)}</strong>
              <span><DeltaValue value={detail.changePct} /></span>
            </div>
          </div>
          <div className="ck-stock-chart">
            {hasBars ? (
              <>
                <Sparkline
                  values={closes}
                  changePct={detail.changePct}
                  label={`${detail.name}近 ${closes.length} 个交易日收盘价，区间 ${formatPrice(low)} 至 ${formatPrice(high)}`}
                  strokeWidth={1.8}
                />
                <div className="ck-chart-caption">
                  <span>近 {closes.length} 个交易日 · 收盘价</span>
                  <span>区间 {formatPrice(low)} — {formatPrice(high)}</span>
                </div>
                {recent.length > 1 && (
                  <details className="ck-price-table">
                    <summary>查看价格表（图表的数据视图）</summary>
                    <table>
                      <thead>
                        <tr><th>交易日</th><th>收盘价</th></tr>
                      </thead>
                      <tbody>
                        {recent.map((bar) => (
                          <tr key={bar.date}>
                            <td>{bar.date}</td>
                            <td>{formatPrice(bar.close)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </details>
                )}
              </>
            ) : (
              <p className="ck-empty-text">
                {detail.price === null
                  ? '已登记该标的，但还没有行情记录；价格、涨跌和走势图暂不展示。'
                  : '还没有历史收盘价可画走势；当前价格来自盘中快照。'}
              </p>
            )}
          </div>
        </article>

        <section className="ck-section" aria-labelledby="stock-evidence-title">
          <SectionHeader
            id="stock-evidence-title"
            title="证据链"
            detail="个股页只复述已入库事实与当前论点，不给出买卖动作。"
            action={<SectionLink href="/research">研究页</SectionLink>}
          />
          {detail.evidence.length > 0 ? (
            <div className="ck-card">
              <EvidenceSpine items={detail.evidence} />
            </div>
          ) : (
            <EmptyState title="还没有证据">完成行情与文档入库后，这里会按事实、推断、结论排列。</EmptyState>
          )}
        </section>

        <section className="ck-section" aria-labelledby="stock-thesis-title">
          <SectionHeader
            id="stock-thesis-title"
            title="当前论点"
            detail="没有失效条件的观点，不能算研究论点。"
          />
          {detail.thesis ? (
            <ThesisCard thesis={detail.thesis} />
          ) : (
            <EmptyState
              title="尚未建立可推翻的论点"
              actions={<Link className={buttonVariants({ size: 'sm' })} href="/research">去研究页</Link>}
            >
              先写下判断、支持证据与至少一条失效条件，再让价格变化参与复核。
            </EmptyState>
          )}
        </section>

        <section className="ck-section" aria-labelledby="stock-docs-title">
          <SectionHeader
            id="stock-docs-title"
            title="相关公告"
            detail="按发布时间倒序；原文链接优先于转述。"
          />
          <DocumentList
            documents={detail.documents}
            emptyText="当前没有与该标的关联的已入库公告。"
          />
        </section>

        <p className="ck-inline-meta" style={{ marginTop: 18 }}>
          {priceSource ? '盘中价更新于' : '数据更新于'} {formatTimeWithDate(detail.asOf)}
          {source && <> · <span>{source.name}</span></>}
        </p>
      </CockpitShell>
    </>
  )
}
