import { ArrowDown, ArrowUp } from 'lucide-react'
import type { Breadth, MarketIndex, Turnover } from '@/lib/cockpit/types'
import { formatPrice, formatYi } from '@/lib/cockpit/format'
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
}: {
  indices: MarketIndex[]
  breadth: Breadth
  turnover: Turnover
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
      {sources.length > 0 && (
        <div className="ck-snapshot-source">
          <span>行情来源</span>
          {sources.map((source) => <SourceChip source={source} key={source.id} />)}
          <span>· 收盘后更新</span>
        </div>
      )}
    </div>
  )
}

const TREND_DAYS = 5

/** 指数近 5 个交易日收盘：只此一处表格，平铺展示，不再折叠。 */
export function IndexTrendTable({ indices }: { indices: MarketIndex[] }) {
  if (!indices.some((index) => index.sparkline.length > 1)) return null
  return (
    <div
      className="ck-table-wrap ck-index-table"
      role="region"
      aria-label="指数走势数据表，近 5 个交易日收盘，可横向滚动"
      tabIndex={0}
    >
      <table className="ck-table">
        <thead>
          <tr>
            <th scope="col">指数</th>
            <th scope="col" className="ck-num">涨跌幅</th>
            {Array.from({ length: TREND_DAYS }, (_, position) => (
              <th scope="col" className="ck-num" key={position}>T-{TREND_DAYS - 1 - position}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {indices.map((index) => {
            const recent = index.sparkline.slice(-TREND_DAYS)
            const offset = TREND_DAYS - recent.length
            return (
              <tr key={index.code}>
                <th scope="row">
                  {index.name}
                  <code className="ck-table-sub">{index.code}</code>
                </th>
                <td className="ck-num"><DeltaValue value={index.changePct} /></td>
                {Array.from({ length: TREND_DAYS }, (_, position) => {
                  const value = position < offset ? null : recent[position - offset]
                  return (
                    <td className="ck-num" key={position}>
                      {value == null ? '—' : formatPrice(value)}
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
