import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { RealtimeQuoteView } from '@/lib/desk/types'
import LiveIndexCard from '@/components/cockpit/live-index-card'

function quote(overrides: Partial<RealtimeQuoteView> & Pick<RealtimeQuoteView, 'code' | 'name'>): RealtimeQuoteView {
  const now = new Date().toISOString()
  return {
    price: 3421.55,
    previousClose: 3400,
    changePct: 0.63,
    tradeTime: now,
    sourceId: 'eastmoney',
    fetchedAt: now,
    ...overrides,
  }
}

describe('今日面板 · 三大指数快照', () => {
  it('没有入库快照时三格都明确空态，不伪造数字', () => {
    const { container } = render(<LiveIndexCard initialQuotes={[]} />)
    // 状态徽标另有一个“暂无快照”，按格子查询才数得准
    expect(container.querySelectorAll('.ck-live-index-tile-empty')).toHaveLength(3)
    expect(screen.getAllByText('暂无快照')).toHaveLength(4)
    expect(screen.getByText(/不会用收盘值冒充实时/)).toBeTruthy()
  })

  it('按固定顺序展示三大指数与各自行情时间', () => {
    const now = new Date().toISOString()
    const { container } = render(
      <LiveIndexCard
        initialQuotes={[
          quote({
            code: '399006.SZ', name: '创业板指', price: 2100, previousClose: 2080, changePct: 0.96, tradeTime: now, fetchedAt: now,
          }),
          quote({ code: '000001.SH', name: '上证指数', tradeTime: now, fetchedAt: now }),
          quote({
            code: '399001.SZ', name: '深证成指', price: 10500, previousClose: 10400, changePct: 0.76, tradeTime: now, fetchedAt: now,
          }),
        ]}
      />,
    )
    // 顺序由 LIVE_INDICES 决定，不跟随接口返回顺序
    const names = Array.from(container.querySelectorAll('.ck-live-index-tile-name')).map((el) => el.textContent)
    expect(names).toEqual(['上证指数', '深证成指', '创业板指'])

    expect(screen.getByText('3421.55')).toBeTruthy()
    expect(screen.getByText('+0.63%')).toBeTruthy()
    expect(screen.getByText('+21.55')).toBeTruthy()
    expect(screen.getAllByText(/^行情 \d{2}:\d{2}$/)).toHaveLength(3)
    expect(screen.getByText('盘中快照')).toBeTruthy()

    // 延迟/来源/刷新节奏收进 tooltip，但读屏仍能取到
    const info = screen.getByRole('button', { name: /行情口径/ })
    const label = info.getAttribute('aria-label') ?? ''
    expect(label).toContain('来源 东方财富')
    expect(label).toContain('本地每 30 秒对齐')
  })

  it('缺某只指数时该格单独空态', () => {
    render(<LiveIndexCard initialQuotes={[quote({ code: '000001.SH', name: '上证指数' })]} />)
    expect(screen.getAllByText('暂无快照')).toHaveLength(2)
    expect(screen.getByText('3421.55')).toBeTruthy()
  })

  it('旧快照标注为最近快照，不称盘中', () => {
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    render(
      <LiveIndexCard
        initialQuotes={[quote({ code: '000001.SH', name: '上证指数', tradeTime: old, fetchedAt: old })]}
      />,
    )
    expect(screen.getByText('最近快照')).toBeTruthy()
    // 停更快照不再把收盘后的时长写成“延迟”
    const info = screen.getByRole('button', { name: /行情口径/ })
    expect(info.getAttribute('aria-label')).toContain('行情距今 2 小时')
  })

  it('只有部分指数新鲜时整体标为最近快照，不把旧格算作盘中', () => {
    const now = new Date().toISOString()
    const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    render(
      <LiveIndexCard
        initialQuotes={[
          quote({ code: '000001.SH', name: '上证指数', tradeTime: now, fetchedAt: now }),
          quote({ code: '399001.SZ', name: '深证成指', tradeTime: old, fetchedAt: old }),
        ]}
      />,
    )
    expect(screen.getByText('最近快照')).toBeTruthy()
    expect(screen.queryByText('盘中快照')).not.toBeInTheDocument()
  })
})
