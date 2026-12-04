import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { MarketIndex, SourceRef } from '@/lib/cockpit/types'
import { IndexTrendChart } from '@/components/cockpit/index-trend-chart'

const source: SourceRef = {
  id: 'test-source',
  name: '测试源',
  tier: 1,
  asOf: '2026-12-03',
}

function index(overrides: Partial<MarketIndex> = {}): MarketIndex {
  return {
    code: '000001.SH',
    name: '上证指数',
    close: 3664.02,
    changePct: 0.5,
    sparkline: [3610, 3625, 3601, 3640, 3664.02],
    dates: ['2026-11-27', '2026-11-28', '2026-12-01', '2026-12-02', '2026-12-03'],
    source,
    ...overrides,
  }
}

const deepIndex = index({
  code: '399001.SZ',
  name: '深证成指',
  close: 10_400,
  changePct: 1.1,
  sparkline: [10_000, 10_100, 10_050, 10_300, 10_400],
})

describe('IndexTrendChart', () => {
  it('以区间首日归一画多条指数线，横轴为真实日期、纵轴为涨跌幅', () => {
    render(<IndexTrendChart indices={[index(), deepIndex]} />)

    const chart = screen.getByRole('img', { name: /指数走势/ })
    expect(chart).toHaveAttribute('aria-label', expect.stringContaining('按区间首日收盘归一'))
    expect(screen.queryByRole('table')).toBeNull()

    // 图例按指数给窗口涨跌幅，不同点位共用百分比纵轴
    expect(screen.getByText('上证指数')).toBeInTheDocument()
    expect(screen.getByText('深证成指')).toBeInTheDocument()
    expect(screen.getByText('+1.50%')).toBeInTheDocument()
    expect(screen.getByText('+4.00%')).toBeInTheDocument()

    expect(screen.getByText('11/27')).toBeInTheDocument()
    expect(screen.getByText('12/03')).toBeInTheDocument()
    expect(screen.getByText('0%')).toBeInTheDocument()
  })

  it('悬停或方向键显示逐日收盘与区间涨跌，Escape 收起', () => {
    render(<IndexTrendChart indices={[index(), deepIndex]} />)

    const chart = screen.getByRole('img', { name: /指数走势/ })
    fireEvent.keyDown(chart, { key: 'ArrowLeft' })

    expect(screen.getByText('2026-12-03')).toBeInTheDocument()
    expect(screen.getByText('3664.02')).toBeInTheDocument()
    expect(screen.getByText('10400.00')).toBeInTheDocument()

    fireEvent.keyDown(chart, { key: 'ArrowLeft' })
    expect(screen.getByText('2026-12-02')).toBeInTheDocument()

    fireEvent.keyDown(chart, { key: 'Escape' })
    expect(screen.queryByText('2026-12-02')).toBeNull()
  })

  it('区间筛选只改展示窗口，颜色始终跟随指数', () => {
    const dates = Array.from({ length: 20 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    const values = Array.from({ length: 20 }, (_, i) => 100 + i)
    const long = index({ sparkline: values, dates })
    const longDeep = index({
      code: '399001.SZ',
      name: '深证成指',
      sparkline: values.map((value) => value * 10),
      dates,
    })
    const { container } = render(<IndexTrendChart indices={[long, longDeep]} />)

    const near20 = screen.getByRole('button', { name: '近20日' })
    expect(near20).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('11/01')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '近5日' }))
    expect(screen.getByRole('button', { name: '近5日' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('11/01')).toBeNull()
    expect(screen.getByText('11/16')).toBeInTheDocument()

    const strokes = Array.from(container.querySelectorAll('polyline')).map((line) => line.getAttribute('stroke'))
    expect(strokes).toEqual(['#2563eb', '#e11d48'])
  })

  it('缺少日期时退回 T-n 标注', () => {
    const undated = index({ dates: undefined })
    render(<IndexTrendChart indices={[undated]} />)

    expect(screen.getByText('T-4')).toBeInTheDocument()
    expect(screen.getByText('T-0')).toBeInTheDocument()
  })

  it('没有可画的走势时整块留空，不渲染空坐标系', () => {
    const { container, rerender } = render(<IndexTrendChart indices={[]} />)
    expect(container).toBeEmptyDOMElement()

    rerender(<IndexTrendChart indices={[index({ sparkline: [3600] })]} />)
    expect(container).toBeEmptyDOMElement()
  })
})
