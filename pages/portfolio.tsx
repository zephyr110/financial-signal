import Head from 'next/head'
import Link from 'next/link'
import { useRouter } from 'next/router'
import type { GetServerSideProps } from 'next'
import type { PortfolioView, PositionView, SourceHealth } from '@/lib/cockpit/types'
import { formatCny, formatPrice, formatShortDate, formatSignedPct, formatTimeWithDate } from '@/lib/cockpit/format'
import { ensureCockpitDemoSeed } from '@/lib/cockpit/demo'
import { getPortfolio, getSourceHealth } from '@/lib/cockpit/repo'
import { serializable } from '@/lib/cockpit/page-data'
import { CockpitShell } from '@/components/cockpit/cockpit-shell'
import { PortfolioEditor, PortfolioRemove } from '@/components/cockpit/portfolio-editor'
import { PortfolioQuotesRefresh, portfolioQuoteSignature } from '@/components/cockpit/live-pricing-refresh'
import { liveQuotesAvailable } from '@/lib/cockpit/live-mode'
import { buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { RiskCard } from '@/components/ui/risk-card'
import {
  Disclosure,
  EmptyState,
  SectionHeader,
  SourceChip,
} from '@/components/cockpit/bits'

interface PortfolioProps {
  portfolio: PortfolioView | null
  sourceHealth: SourceHealth[]
  /** 部署是否可能有盘中快照；没有时签名永远不会变，不启用轮询。 */
  liveQuotes?: boolean
  loadError?: string
}

export const getServerSideProps: GetServerSideProps<PortfolioProps> = async () => {
  try {
    if (process.env.COCKPIT_DEMO === '1') await ensureCockpitDemoSeed()
    const liveQuotes = await liveQuotesAvailable()
    const [portfolio, sourceHealth] = await Promise.all([
      getPortfolio({ live: liveQuotes }),
      getSourceHealth(),
    ])
    return { props: serializable({ portfolio, sourceHealth, liveQuotes }) }
  } catch (err) {
    console.error('[portfolio]', err instanceof Error ? err.message : err)
    return {
      props: {
        portfolio: null,
        sourceHealth: [],
        loadError: '持仓数据暂时不可用，请稍后刷新。',
      },
    }
  }
}

function pnlTone(value: number): string {
  return value > 0 ? 'ck-up' : value < 0 ? 'ck-down' : 'ck-flat'
}

/** 现价的行情时间：盘中给时分，收盘价给日期；旧价由 stale 标签单独标注。 */
function priceTimeLabel(position: PositionView): string | null {
  if (position.price === null) return null
  if (position.priceAt) return `行情 ${formatTimeWithDate(position.priceAt)}`
  if (position.priceDate && !position.stalePrice) return `收盘 ${formatShortDate(position.priceDate)}`
  return null
}

export default function PortfolioPage({ portfolio, sourceHealth, liveQuotes = false, loadError }: PortfolioProps) {
  const router = useRouter()
  const addCode = typeof router.query.add === 'string' ? router.query.add.trim() : ''
  const empty = !portfolio || portfolio.positions.length === 0
  const missingPriceCount = portfolio ? portfolio.positions.filter((position) => position.price === null).length : 0

  return (
    <>
      <Head>
        <title>持仓 · 财经信号</title>
        <meta name="description" content="个人持仓市值、暴露与风险约束" />
      </Head>
      <CockpitShell
        title="持仓"
        eyebrow="持仓账本"
        subtitle="先看暴露与集中度，再看浮动盈亏。市值按最新价计算（盘中优先实时快照并标注行情时间），缺价持仓不计入。"
        isDemo={portfolio?.isDemo}
        sourceHealth={sourceHealth}
      >
        {loadError && <div className="ck-error-banner">{loadError}</div>}
        {liveQuotes && <PortfolioQuotesRefresh signature={portfolioQuoteSignature(portfolio)} />}

        <Disclosure
          title="录入或更新持仓"
          hint="同一代码会按股数加权合并"
          headingLevel={2}
          defaultOpen={addCode !== ''}
        >
          <PortfolioEditor initialCode={addCode} />
        </Disclosure>

        {loadError ? null : empty ? (
          <EmptyState
            title="还没有可计算的持仓"
            actions={(
              <>
                <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/watchlist">查看自选</Link>
                <Link className={buttonVariants({ size: 'sm' })} href="/tasks">生成周度复盘</Link>
              </>
            )}
          >
            展开上方“录入或更新持仓”，填入股票、股数与成本。最新价入库后才会计算市值、浮动盈亏与行业暴露。
          </EmptyState>
        ) : (
          <>
            <section className="ck-section" aria-labelledby="portfolio-summary-title">
              <SectionHeader
                id="portfolio-summary-title"
                title="组合概览"
                detail={`${portfolio.positions.length} 只持仓 · 金额按最新价计算（盘中优先实时快照），仅供参考`}
              />
              <div className="ck-summary-grid">
                <Card size="sm" className="ck-metric gap-0">
                  <span className="ck-metric-label">总市值</span>
                  <p className="ck-metric-value">{formatCny(portfolio.totalValue, true)}</p>
                  <p className="ck-metric-note">缺少最新价的持仓未计入</p>
                </Card>
                <Card size="sm" className="ck-metric gap-0">
                  <span className="ck-metric-label">持仓成本</span>
                  <p className="ck-metric-value">{formatCny(portfolio.costBasis, true)}</p>
                  <p className="ck-metric-note">
                    {missingPriceCount > 0
                      ? `按已计价持仓的买入均价合计；${missingPriceCount} 只缺价未计入`
                      : '按买入均价合计'}
                  </p>
                </Card>
                <Card size="sm" className="ck-metric gap-0">
                  <span className="ck-metric-label">浮动盈亏</span>
                  <p className="ck-metric-value">
                    <span className={pnlTone(portfolio.totalPnl)}>
                      {formatCny(portfolio.totalPnl, true)}
                    </span>
                  </p>
                  <p className="ck-metric-note">
                    {portfolio.totalPnlPct === null ? '成本数据不足，无法计算' : formatSignedPct(portfolio.totalPnlPct)}
                  </p>
                </Card>
                <Card size="sm" className="ck-metric gap-0">
                  <span className="ck-metric-label">前三大集中度</span>
                  <p className="ck-metric-value">{portfolio.concentration.toFixed(1)}%</p>
                  <p className="ck-metric-note">单票超过 40% 时标记为风险</p>
                </Card>
              </div>
            </section>

            <section className="ck-section" aria-labelledby="risks-title">
              <SectionHeader
                id="risks-title"
                title="风险与约束"
                detail="只描述组合结构，不构成买卖建议。"
              />
              {portfolio.risks.length > 0 ? (
                <div className="space-y-2">
                  {portfolio.risks.map((risk) => (
                    <RiskCard
                      key={`${risk.level}-${risk.title}`}
                      tone={risk.level}
                      title={risk.title}
                    >
                      {risk.detail}
                    </RiskCard>
                  ))}
                </div>
              ) : (
                <EmptyState title="还没有触发结构风险">不代表持仓安全，只说明当前规则未发现集中度或缺价问题。</EmptyState>
              )}
            </section>

            <section className="ck-section" aria-labelledby="exposure-title">
              <SectionHeader
                id="exposure-title"
                title="行业暴露"
                detail="按当前市值加权；行业分类来自标的档案。"
              />
              {portfolio.exposure.length === 0 ? (
                <EmptyState title="还没有行业暴露">补齐持仓最新价后可计算行业权重。</EmptyState>
              ) : (
                <div className="ck-card ck-exposure-list">
                  {portfolio.exposure.map((item) => (
                    <div className="ck-exposure-row" key={item.industry}>
                      <div className="ck-exposure-head">
                        <span className="ck-exposure-name">{item.industry}</span>
                        <span className="ck-exposure-value">{item.weight.toFixed(1)}%</span>
                      </div>
                      <div className="ck-exposure-track">
                        <div
                          className="ck-exposure-fill"
                          style={{ width: `${Math.max(0, Math.min(100, item.weight))}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="ck-section" aria-labelledby="positions-title">
              <SectionHeader
                id="positions-title"
                title="持仓明细"
                detail="按最新价标记（盘中优先实时快照，并标注行情时间）；权重按总市值计算。"
              />
              <div className="ck-positions-cards">
                {portfolio.positions.map((position) => (
                  <article className="ck-card ck-position" key={position.code}>
                    <div className="ck-position-head">
                      <div className="ck-position-id">
                        <div className="ck-position-code">
                          <span>{position.code}</span>
                        </div>
                        <Link className="ck-position-name" href={`/stock/${encodeURIComponent(position.code)}`}>
                          {position.name}
                        </Link>
                        <span className="ck-position-industry">{position.industry}</span>
                      </div>
                      <div className="ck-position-value">
                        {position.price === null ? '缺价' : formatCny(position.marketValue, true)}
                        <span>市值 · 权重 {position.weight.toFixed(1)}%</span>
                      </div>
                    </div>
                    <div className="ck-position-grid">
                      <div className="ck-position-cell">
                        <span>现价</span>
                        <b>{position.price === null ? '—' : formatPrice(position.price)}</b>
                        {priceTimeLabel(position) && (
                          <small className="ck-quote-time">{priceTimeLabel(position)}</small>
                        )}
                        {position.stalePrice && position.priceDate && (
                          <small className="ck-stale-tag">旧价 {formatShortDate(position.priceDate)}</small>
                        )}
                      </div>
                      <div className="ck-position-cell">
                        <span>成本</span>
                        <b>{formatPrice(position.avgCost)}</b>
                      </div>
                      <div className="ck-position-cell">
                        <span>浮动盈亏</span>
                        <b className={position.price === null ? 'ck-flat' : pnlTone(position.pnl)}>
                          {position.price === null ? '—' : formatCny(position.pnl, true)}
                        </b>
                        {position.price !== null && position.pnlPct !== null && (
                          <small className={pnlTone(position.pnl)}>{formatSignedPct(position.pnlPct)}</small>
                        )}
                      </div>
                      <div className="ck-position-cell">
                        <span>股数</span>
                        <b>{position.shares.toLocaleString('zh-CN')}</b>
                      </div>
                    </div>
                    <div className="ck-position-foot">
                      <SourceChip source={position.source} />
                      <PortfolioRemove code={position.code} name={position.name} />
                    </div>
                  </article>
                ))}
              </div>

              <div
                className="ck-table-wrap ck-positions-table"
                role="region"
                aria-label="持仓明细，可横向滚动"
                tabIndex={0}
              >
                <table className="ck-table">
                  <thead>
                    <tr>
                      <th scope="col">标的</th>
                      <th scope="col">行业</th>
                      <th scope="col" className="ck-num">股数</th>
                      <th scope="col" className="ck-num">现价</th>
                      <th scope="col" className="ck-num">市值</th>
                      <th scope="col" className="ck-num">浮动盈亏</th>
                      <th scope="col" className="ck-table-action">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {portfolio.positions.map((position) => (
                      <tr key={position.code}>
                        <td className="ck-table-ident">
                          <div className="ck-table-ident-main">
                            <Link className="ck-table-code" href={`/stock/${encodeURIComponent(position.code)}`}>
                              {position.code}
                            </Link>
                            <span className="ck-table-name">{position.name}</span>
                          </div>
                          <SourceChip source={position.source} />
                        </td>
                        <td className="ck-table-industry">{position.industry}</td>
                        <td className="ck-num">
                          {position.shares.toLocaleString('zh-CN')}
                          <span className="ck-table-sub">成本 {formatPrice(position.avgCost)}</span>
                        </td>
                        <td className="ck-num">
                          {position.price === null ? '缺价' : formatPrice(position.price)}
                          {priceTimeLabel(position) && (
                            <span className="ck-quote-time">{priceTimeLabel(position)}</span>
                          )}
                          {position.stalePrice && position.priceDate && (
                            <span className="ck-stale-tag">旧价 {formatShortDate(position.priceDate)}</span>
                          )}
                        </td>
                        <td className="ck-num">
                          {position.marketValue ? formatCny(position.marketValue, true) : '—'}
                          <span className="ck-table-sub">权重 {position.weight.toFixed(1)}%</span>
                        </td>
                        <td className="ck-num">
                          {position.price === null ? (
                            '—'
                          ) : (
                            <>
                              <span className={pnlTone(position.pnl)}>
                                {formatCny(position.pnl, true)}
                              </span>
                              {position.pnlPct !== null && (
                                <span className="ck-table-sub">{formatSignedPct(position.pnlPct)}</span>
                              )}
                            </>
                          )}
                        </td>
                        <td className="ck-table-action">
                          <PortfolioRemove code={position.code} name={position.name} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </CockpitShell>
    </>
  )
}
