import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { RealtimeQuoteView } from '@/lib/desk/types'
import LiveIndexCard from '@/components/cockpit/live-index-card'

describe('今日面板 · 上证指数快照', () => {
  it('没有入库快照时明确空态，不伪造数字', () => {
    render(<LiveIndexCard initialQuote={null} />)
    expect(screen.getByText('暂无快照')).toBeTruthy()
    expect(screen.getByText(/不会用收盘值冒充实时/)).toBeTruthy()
    expect(screen.queryByText(/昨收/)).toBeNull()
  })

  it('展示现价、涨跌与昨收，延迟/来源收进口径提示', () => {
    const quote: RealtimeQuoteView = {
      code: '000001.SH',
      name: '上证指数',
      price: 3421.55,
      previousClose: 3400,
      changePct: 0.63,
      tradeTime: new Date(Date.now() - 12_000).toISOString(),
      sourceId: 'eastmoney',
      fetchedAt: new Date().toISOString(),
    }
    render(<LiveIndexCard initialQuote={quote} />)
    expect(screen.getByText('3421.55')).toBeTruthy()
    expect(screen.getByText('+0.63%')).toBeTruthy()
    expect(screen.getByText('+21.55')).toBeTruthy()
    expect(screen.getByText('昨收 3400.00')).toBeTruthy()
    expect(screen.getByText('盘中快照')).toBeTruthy()
    expect(screen.queryByText('延迟 12 秒')).toBeNull()
    const info = screen.getByRole('button', { name: /行情口径/ })
    expect(info.getAttribute('aria-label')).toContain('延迟 12 秒')
    expect(info.getAttribute('aria-label')).toContain('来源 东方财富')
    expect(info.getAttribute('aria-label')).toContain('本地每 30 秒对齐')
  })

  it('旧快照标注为最近快照，不称盘中', () => {
    const quote: RealtimeQuoteView = {
      code: '000001.SH',
      name: '上证指数',
      price: 3421.55,
      previousClose: 3400,
      changePct: 0.63,
      tradeTime: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
      sourceId: 'sina',
      fetchedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    }
    render(<LiveIndexCard initialQuote={quote} />)
    expect(screen.getByText('最近快照')).toBeTruthy()
    // 停更快照不再把收盘后的时长写成“延迟”
    const info = screen.getByRole('button', { name: /行情口径/ })
    expect(info.getAttribute('aria-label')).toContain('行情距今 2 小时')
  })
})
