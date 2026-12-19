import Head from 'next/head'
import Link from 'next/link'
import type { GetServerSideProps } from 'next'
import type { LeverageView, SourceHealth, TodayPayload } from '@/lib/cockpit/types'
import { formatDateCn, formatShortDate, formatTime, briefQualityHint, todayShanghai } from '@/lib/cockpit/format'
import { ensureCockpitDemoSeed } from '@/lib/cockpit/demo'
import { isChinaMarketOpen } from '@/lib/china-calendar'
import { LIVE_INDEX_CODES } from '@/lib/cockpit/live-indices'
import { liveQuotesAvailable } from '@/lib/cockpit/live-mode'
import {
  getLatestMarginDate,
  getLatestMarketDate,
  getLeverageView,
  getSourceHealth,
  getTodayPayload,
} from '@/lib/cockpit/repo'
import { todayBriefState, type TodayBriefState } from '@/lib/cockpit/today-state'
import { serializable } from '@/lib/cockpit/page-data'
import { stripToolProtocolFromAnswer } from '@/lib/agent/format'
import { getRealtimeQuote } from '@/lib/desk/repo'
import type { RealtimeQuoteView } from '@/lib/desk/types'
import { CockpitShell } from '@/components/cockpit/cockpit-shell'
import { EvidenceSpine } from '@/components/cockpit/evidence-spine'
import { MarketSnapshot } from '@/components/cockpit/market-pulse'
import { IndexTrendChart } from '@/components/cockpit/index-trend-chart'
import { DocumentList } from '@/components/cockpit/document-list'
import { TodayTabs } from '@/components/TodayTabs'
import { TodayAutoRefresh } from '@/components/cockpit/today-auto-refresh'
import LiveIndexCard from '@/components/cockpit/live-index-card'
import LeverageStrip from '@/components/cockpit/leverage-strip'
import { buttonVariants } from '@/components/ui/button'
import {
  BriefQualityList,
  ConfidencePill,
  Disclosure,
  EmptyState,
  SectionHeader,
  SectionLink,
  SourceChip,
  ThesisTag,
} from '@/components/cockpit/bits'

interface TodayProps {
  payload: TodayPayload | null
  sourceHealth: SourceHealth[]
  briefState: TodayBriefState
  liveQuotes: RealtimeQuoteView[]
  leverage: LeverageView | null
  marginAsOf: string | null
  loadError?: string
}

export const getServerSideProps: GetServerSideProps<TodayProps> = async () => {
  try {
    if (process.env.COCKPIT_DEMO === '1') await ensureCockpitDemoSeed()
    const [payload, sourceHealth, latestMarketDate, leverage, marginAsOf] = await Promise.all([
      getTodayPayload(),
      getSourceHealth(),
      getLatestMarketDate(),
      getLeverageView().catch(() => null),
      getLatestMarginDate().catch(() => null),
    ])
    const today = todayShanghai()
    const marketOpen = payload && payload.tradeDate !== today
      ? await isChinaMarketOpen(today, { allowNetwork: false }).catch(() => null)
      : null
    const briefState = payload
      ? todayBriefState({ reportDate: payload.tradeDate, today, latestMarketDate, marketOpen })
      : 'current'
    // 当日简报以收盘快照为准；盘中快照只在简报尚未更新到当天时出现，避免同一指数出现两次。
    // 卡片只在无简报或等待收盘/生成时渲染，休市日不必白读三条快照。
    const wantsLive = !payload || briefState === 'pending-close' || briefState === 'pending-generate'
    const liveQuotes = wantsLive
      && payload?.tradeDate !== today
      && await liveQuotesAvailable()
      ? (await Promise.all(LIVE_INDEX_CODES.map((code) => getRealtimeQuote(code).catch(() => null))))
          .filter((quote): quote is RealtimeQuoteView => quote != null)
      : []
    return { props: serializable({ payload, sourceHealth, briefState, liveQuotes, leverage, marginAsOf }) }
  } catch (err) {
    console.error('[today]', err instanceof Error ? err.message : err)
    return {
      props: {
        payload: null,
        sourceHealth: [],
        briefState: 'current',
        liveQuotes: [],
        leverage: null,
        marginAsOf: null,
        loadError: '数据暂时不可用。请稍后刷新，或到任务中心重新生成收盘简报。',
      },
    }
  }
}

export default function TodayPage({
  payload,
  sourceHealth,
  briefState,
  liveQuotes,
  leverage,
  marginAsOf,
  loadError,
}: TodayProps) {
  if (!payload) {
    return (
      <>
        <Head>
          <title>今日概览 · 财经信号</title>
          <meta name="description" content="个人收盘研究简报" />
        </Head>
        <CockpitShell
          title="今日概览"
          subtitle="收盘后先看事实，再判断原观点是否需要修正"
          tabs={<TodayTabs />}
          sourceHealth={sourceHealth}
        >
          <TodayAutoRefresh signature="" />
          {loadError ? (
            <EmptyState
              title="收盘简报加载失败"
              actions={(
                <Link className={buttonVariants({ size: 'sm' })} href="/today">重新加载</Link>
              )}
            >
              {loadError}
            </EmptyState>
          ) : (
            <>
              <LiveIndexCard initialQuotes={liveQuotes} />
              <LeverageStrip view={leverage} />
              <EmptyState
                title="还没有收盘简报"
                actions={(
                  <>
                    <Link className={buttonVariants({ size: 'sm' })} href="/tasks">生成收盘简报</Link>
                    <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/watchlist">先看自选</Link>
                  </>
                )}
              >
                简报由收盘行情、政策与公告共同生成。数据源未就绪时会标注降级原因，不会用旧数据冒充最新简报。
              </EmptyState>
            </>
          )}
        </CockpitShell>
      </>
    )
  }

  const { hero, indices, breadth, turnover, impacts, documents, tomorrow, dataQuality } = payload
  const reportDateCn = formatDateCn(payload.tradeDate)
  let notice: { title: string; detail: string; action: boolean } | null = null
  if (briefState === 'closed') {
    notice = { title: '今天休市', detail: `下方为最近交易日 ${reportDateCn} 的简报。`, action: false }
  } else if (briefState === 'pending-generate') {
    notice = {
      title: '收盘简报尚未生成',
      detail: `今日行情已入库；生成后这里会换成今日简报。下方仍是 ${reportDateCn} 的简报。`,
      action: true,
    }
  } else if (briefState === 'pending-close') {
    notice = {
      title: '收盘简报尚未生成',
      detail: `今日收盘行情尚未入库，约 15:45 完成后可生成。下方仍是 ${reportDateCn} 的简报。`,
      action: false,
    }
  } else if (briefState === 'unknown') {
    notice = { title: '收盘简报尚未生成', detail: `下方为最近一期 ${reportDateCn} 的简报。`, action: true }
  }
  const confidenceInputs = [
    ['数据完整度', hero.confidence.inputs.completeness],
    ['时效性', hero.confidence.inputs.freshness],
    ['指标一致性', hero.confidence.inputs.agreement],
    ['来源质量', hero.confidence.inputs.sourceQuality],
  ] as const
  return (
    <>
      <Head>
        <title>今日概览 · 财经信号</title>
        <meta name="description" content={`${payload.tradeDate} 收盘简报，个人研究用途，不构成投资建议`} />
      </Head>
      <CockpitShell
        title="今日概览"
        subtitle={`${formatDateCn(payload.tradeDate)} · 第 ${payload.issueNo} 期 · 简报生成于 ${formatTime(payload.generatedAt)}`}
        isDemo={payload.isDemo}
        tabs={<TodayTabs />}
        sourceHealth={sourceHealth}
      >
        <TodayAutoRefresh
          signature={`${payload.tradeDate}|${payload.issueNo}|${payload.generatedAt}|${marginAsOf ?? ''}`}
        />
        {notice && (
          <aside
            className={`ck-brief-notice${briefState === 'closed' ? ' is-closed' : ''}`}
            aria-label="简报时效提示"
          >
            <div className="ck-brief-notice-main">
              <strong>{notice.title}</strong>
              <span>{notice.detail}</span>
            </div>
            {notice.action && (
              <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/tasks">
                去任务中心
              </Link>
            )}
          </aside>
        )}
        {(briefState === 'pending-close' || briefState === 'pending-generate') && (
          <LiveIndexCard initialQuotes={liveQuotes} />
        )}
        {indices.some((index) => index.sparkline.length > 1) && (
          <section className="ck-section ck-index-trend" aria-labelledby="index-trend-title">
            <SectionHeader
              id="index-trend-title"
              title="指数走势"
              detail={`截至 ${formatShortDate(payload.tradeDate)} 收盘的近 20 个交易日，按区间首日归一显示涨跌幅；与上方收盘快照同源，悬停或聚焦查看逐日明细。`}
            />
            <div className="ck-card ck-card-pad">
              <IndexTrendChart indices={indices} />
            </div>
          </section>
        )}
        <LeverageStrip view={leverage} />
        <article className="ck-card ck-hero-card" aria-labelledby="brief-claim">
          <div className="ck-hero-top">
            <span className="ck-hero-kicker">收盘判断</span>
            <div className="ck-hero-meta">
              <ConfidencePill confidence={hero.confidence} />
            </div>
          </div>
          <h2 className="ck-hero-claim" id="brief-claim">{hero.claim}</h2>

          <MarketSnapshot indices={indices} breadth={breadth} turnover={turnover} asOf={payload.tradeDate} />

          <EvidenceSpine items={hero.evidence} />

          {payload.narrative && (
            <Disclosure
              className="ck-hero-extra"
              title="AI 叙述"
              headingLevel={3}
              summaryLabel="AI 叙述，不改写数字与来源"
            >
              <p className="ck-hero-narrative">{stripToolProtocolFromAnswer(payload.narrative.text)}</p>
            </Disclosure>
          )}

          <Disclosure
            className="ck-hero-extra"
            title="置信度构成"
            hint={`${Math.round(hero.confidence.score * 100)} / 100`}
            headingLevel={3}
          >
            <div className="ck-confidence-breakdown">
              {confidenceInputs.map(([label, value]) => {
                const pct = Math.round(Math.max(0, Math.min(1, value)) * 100)
                return (
                  <div className="ck-confidence-item" key={label}>
                    <div className="ck-confidence-item-head">
                      <span>{label}</span>
                      <b>{pct}%</b>
                    </div>
                    <div className="ck-confidence-item-track">
                      <div className="ck-confidence-item-fill" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                )
              })}
            </div>
            <p className="ck-confidence-note">四项由服务端按固定规则计算；缺数据、过期或来源冲突会压低分数，不由生成内容自评。</p>
          </Disclosure>

          {dataQuality.length > 0 && (
            <Disclosure
              className="ck-hero-extra"
              title="本期简报数据质量"
              hint={briefQualityHint(dataQuality) || `${dataQuality.length} 个来源`}
              headingLevel={3}
              summaryLabel="本期简报数据质量，生成简报时的来源快照"
            >
              <p className="ck-quality-note">生成简报时的来源快照，不随后续同步变化。</p>
              <BriefQualityList items={dataQuality} />
            </Disclosure>
          )}

          <div className="ck-hero-foot">
            <div className="ck-hero-actions">
              <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/agent?tab=research">核对论点</Link>
              <Link className={buttonVariants({ size: 'sm' })} href="/tasks">派发任务</Link>
            </div>
          </div>
        </article>

        <section className="ck-section" aria-labelledby="impact-title">
          <SectionHeader
            id="impact-title"
            title="对你的影响"
            detail="按简报交易日的涨跌幅绝对值取持仓与自选的前 3 个标的；只描述影响，不给出买卖建议。"
            action={<SectionLink href="/watchlist?tab=portfolio">持仓详情</SectionLink>}
          />
          {impacts.length === 0 ? (
            <EmptyState title="没有可计算的持仓或自选行情">
              该交易日收盘行情没有覆盖你的持仓与自选，影响分析留空，不推测涨跌。
            </EmptyState>
          ) : (
            <div className="ck-card ck-impact-list">
              {impacts.map((impact) => {
                const sourceEvidence = impact.evidence.find((item) => item.source)
                return (
                  <article className="ck-impact" key={impact.code}>
                    <div className="ck-impact-code">
                      <span>{impact.code}</span>
                      <span className="ck-impact-name">{impact.name}</span>
                    </div>
                    <div className="ck-impact-main">
                      <p className="ck-impact-headline">{impact.headline}</p>
                      <p className="ck-impact-detail">{impact.detail}</p>
                      <div className="ck-impact-meta">
                        {impact.thesisStatus && <ThesisTag status={impact.thesisStatus} />}
                        {sourceEvidence?.source && <SourceChip source={sourceEvidence.source} />}
                        <Link className="ck-link" href={`/stock/${encodeURIComponent(impact.code)}`}>
                          查看证据
                        </Link>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </section>

        <section className="ck-section" aria-labelledby="documents-title">
          <SectionHeader
            id="documents-title"
            title="政策与公告"
            detail="只列已入库、可回溯到原始来源的文档；聚合线索不进入结论。"
            action={<SectionLink href="/">看新闻线索</SectionLink>}
          />
          <DocumentList documents={documents} />
        </section>

        <section className="ck-section" aria-labelledby="tomorrow-title">
          <SectionHeader
            id="tomorrow-title"
            title="明日验证"
            detail="不是预测清单，而是明天开盘后需要逐项确认的条件。"
          />
          {tomorrow.length > 0 ? (
            <div className="ck-card ck-focus-list">
              <ol>
                {tomorrow.map((item, index) => (
                  <li className="ck-focus-item" key={item}>
                    <span className="ck-focus-index">{String(index + 1).padStart(2, '0')}</span>
                    <span className="ck-focus-text">{item}</span>
                  </li>
                ))}
              </ol>
            </div>
          ) : (
            <EmptyState title="没有新的验证项">当前判断暂时不需要额外条件来确认或推翻。</EmptyState>
          )}
        </section>

      </CockpitShell>
    </>
  )
}
