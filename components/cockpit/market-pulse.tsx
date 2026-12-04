import { ArrowDown, ArrowUp } from 'lucide-react'
import type { Breadth, MarketIndex, Turnover } from '@/lib/cockpit/types'
import { formatPrice, formatShortDate, formatYi } from '@/lib/cockpit/format'
import { Hint } from '@/components/ui/hint'
import { DeltaValue, SourceChip } from './bits'

function breadthSegments(breadth: Breadth) {
  return [
    { key: 'up', value: breadth.up, label: '上涨', tone: 'ck-up' },
    { key: 'flat', value: breadth.flat, label: '平盘', tone: 'ck-flat' },
    { key: 'down', value: breadth.down, label: '下跌', tone: 'ck-down' },
  ].filter((segment) => segment.value > 0)
}

/** 首屏快照：只留收盘后最该先看到的三个指数、涨跌家数与成交额。 */
export function MarketSnapshot({
  indices,
  breadth,
  turnover,
  asOf,
}: {
  indices: MarketIndex[]
  breadth: Breadth
  turnover: Turnover
  /** 收盘数据日期；有值时写明截至哪天，别让读者把旧收盘当今日。 */
  asOf?: string
}) {
  const total = breadth.up + breadth.flat + breadth.down
  const limitsKnown = breadth.limitUpDownAvailable !== false
  const segments = breadthSegments(breadth)
  const quoteSource = indices.find((index) => index.source)?.source
  const sources = [quoteSource, breadth.source, turnover.source]
    .filter((source): source is NonNullable<typeof source> => Boolean(source))
    .filter((source, index, all) => all.findIndex((item) => item.id === source.id) === index)

  return (
    <div className="ck-snapshot" role="group" aria-label="收盘行情快照">
      <div className="ck-snapshot-indices">
        {indices.map((index) => (
          <div className="ck-snapshot-index" key={index.code}>
            <span className="ck-snapshot-name">
              {index.name}
              <code>{index.code}</code>
            </span>
            <strong>{formatPrice(index.close)}</strong>
            <DeltaValue value={index.changePct} />
          </div>
        ))}
      </div>
      <div className="ck-snapshot-stats">
        <div>
          <span className="ck-snapshot-label">涨跌家数</span>
          <div className="ck-snapshot-breadth-line">
            <span
              className="ck-snapshot-bar"
              role="img"
              aria-label={`上涨 ${breadth.up} 家，平盘 ${breadth.flat} 家，下跌 ${breadth.down} 家`}
            >
              {segments.map((segment) => (
                <span
                  className={`ck-snapshot-seg ${segment.tone}`}
                  key={segment.key}
                  style={{ flex: `${segment.value} 0 0%` }}
                />
              ))}
            </span>
            <span className="ck-snapshot-breadth-nums">
              <b className="ck-up inline-flex items-center gap-0.5">
                <ArrowUp className="size-3" aria-hidden="true" />
                {breadth.up.toLocaleString('zh-CN')}
              </b>
              <span className="ck-sep">/</span>
              <b className="ck-down inline-flex items-center gap-0.5">
                <ArrowDown className="size-3" aria-hidden="true" />
                {breadth.down.toLocaleString('zh-CN')}
              </b>
            </span>
          </div>
          <Hint content={limitsKnown ? undefined : '本次未取到涨跌停统计'}>
            <span className="ck-snapshot-breakdown">
              {/* 拆成两组，窄屏换行时不会把「跌停」单独甩到下一行。 */}
              <span>平盘 {breadth.flat.toLocaleString('zh-CN')} · 全市场 {total.toLocaleString('zh-CN')} 家</span>
              <span className="ck-nowrap">
                涨停 {limitsKnown ? breadth.limitUp : '—'} / 跌停 {limitsKnown ? breadth.limitDown : '—'}
              </span>
            </span>
          </Hint>
        </div>
        <div className="ck-snapshot-turnover">
          <span className="ck-snapshot-label">两市成交</span>
          <strong>{formatYi(turnover.value)}</strong>
          <DeltaValue value={turnover.changePct} />
        </div>
      </div>
      {(sources.length > 0 || asOf) && (
        <div className="ck-snapshot-source">
          {sources.length > 0 && (
            <>
              <span>行情来源</span>
              {sources.map((source) => <SourceChip source={source} key={source.id} />)}
            </>
          )}
          <span>
            {sources.length > 0 ? '· ' : ''}
            {asOf ? `截至 ${formatShortDate(asOf)} 收盘` : '收盘后更新'}
          </span>
        </div>
      )}
    </div>
  )
}
