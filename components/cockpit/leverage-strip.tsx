import { Activity } from 'lucide-react'
import type { LeverageView } from '@/lib/cockpit/types'
import { formatSignedPct, formatYi, formatYiCompact } from '@/lib/cockpit/format'
import { Hint } from '@/components/ui/hint'
import { Disclosure, SourceChip, Sparkline } from './bits'

function pct(value: number | null, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(digits)}%`
}

/** 两融是 T-1 数据；有余量才算 T-N，日历不足时只显示截至日期。 */
function asOfLabel(view: LeverageView): string {
  const date = view.asOf.slice(5)
  if (view.asOfLag == null || view.asOfLag === 0) return `截至 ${date}`
  return `截至 ${date}（T-${view.asOfLag}）`
}

/** 今日看板的杠杆温度条：两融余额/流通市值 + 融资买入活跃度，均用中性色，不套涨跌红绿。 */
export default function LeverageStrip({ view }: { view: LeverageView | null }) {
  if (!view) {
    return (
      <section className="ck-card ck-leverage" aria-label="两融杠杆温度">
        <div className="ck-leverage-head">
          <Activity className="ck-leverage-icon" aria-hidden="true" />
          <h2 className="ck-leverage-title">杠杆温度</h2>
          <span className="ck-leverage-asof">暂无数据</span>
        </div>
        <p className="ck-leverage-empty">
          两融汇总由收盘任务从东方财富抓取（交易所 T-1 数据）；尚未入库时不做估算，也不显示为 0。
        </p>
      </section>
    )
  }

  const trendLabel = `两融余额近 ${view.series.length} 个交易日走势`
  return (
    <section className="ck-card ck-leverage" aria-labelledby="leverage-title">
      <div className="ck-leverage-head">
        <Activity className="ck-leverage-icon" aria-hidden="true" />
        <h2 className="ck-leverage-title" id="leverage-title">杠杆温度</h2>
        <span className="ck-leverage-asof">
          {asOfLabel(view)}
          {view.stale && <span className="ck-leverage-stale">数据滞后</span>}
        </span>
        <span className="ck-leverage-source"><SourceChip source={view.source} /></span>
      </div>

      <div className="ck-leverage-grid">
        <div className="ck-leverage-metric">
          <span className="ck-leverage-label">两融余额</span>
          <strong>{formatYiCompact(view.totalBalance)}</strong>
          <span className="ck-leverage-sub">
            <Hint content="两融余额占 A 股流通市值的比例，在近 3 年交易日中的分位；越高说明当前杠杆越偏高。样本不足 3 年时显示 —。">
              <span>
                两融占流通市值 {pct(view.totalPctOfCirculating)}
                {' · '}
                {view.percentile3y == null ? '近 3 年分位 —' : `近 3 年 ${view.percentile3y}% 分位`}
              </span>
            </Hint>
          </span>
        </div>

        <div className="ck-leverage-metric">
          <span className="ck-leverage-label">融资买入额</span>
          <strong>{formatYiCompact(view.financingBuy)}</strong>
          <span className="ck-leverage-sub">
            <Hint content="融资买入额占两市成交额；同日成交额未入库时显示 —，不跨日借用。">
              <span>占两市成交额 {pct(view.financingBuyRatio, 1)}</span>
            </Hint>
            {view.financingBuy20dAvg != null && (
              <span> · 前 20 日均 {formatYi(view.financingBuy20dAvg)}</span>
            )}
          </span>
        </div>

        <div className="ck-leverage-trend">
          <div className="ck-leverage-trend-head">
            <span className="ck-leverage-label">{view.series.length} 日走势</span>
            <span className="ck-leverage-change">
              {view.change20d == null ? '20 日变化 —' : `20 日变化 ${formatSignedPct(view.change20d)}`}
            </span>
          </div>
          <span className="ck-leverage-spark">
            <Sparkline values={view.series.map((point) => point.value)} label={trendLabel} neutral />
          </span>
        </div>
      </div>

      <Disclosure
        className="ck-leverage-details"
        title="两融明细与口径"
        hint="余额拆分 · 占比 · 5 日变化 · 较前 20 日均"
        headingLevel={3}
      >
        <dl className="ck-leverage-detail-grid">
          <div><dt>融资余额</dt><dd>{formatYi(view.financingBalance)}</dd></div>
          <div><dt>融券余额</dt><dd>{formatYi(view.securitiesBalance)}</dd></div>
          <div><dt>融券占两融</dt><dd>{pct(view.securitiesSharePct)}</dd></div>
          <div><dt>融资余额占流通市值</dt><dd>{pct(view.financingPctOfCirculating)}</dd></div>
          <div><dt>两融余额 5 日变化</dt><dd>{view.change5d == null ? '—' : formatSignedPct(view.change5d)}</dd></div>
          <div><dt>融资买入较前 20 日均</dt><dd>{view.financingBuyVs20dAvg == null ? '—' : formatSignedPct(view.financingBuyVs20dAvg)}</dd></div>
        </dl>
        {view.financingBuyRatio == null && (
          <p className="ck-leverage-note">同日两市成交额尚未入库，融资买入占比暂不计算。</p>
        )}
        <p className="ck-leverage-note">
          两融为交易所 T-1 汇总（东方财富转载）；杠杆水平只描述市场状态，不构成买卖信号。
        </p>
      </Disclosure>
    </section>
  )
}
