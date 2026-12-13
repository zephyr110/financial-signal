import { cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { MarketIndex, SourceRef } from '@/lib/cockpit/types'

// jsdom 没有布局尺寸，给 shadcn ChartContainer 里的 ResponsiveContainer 一个固定画布。
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) =>
      isValidElement(children)
        ? cloneElement(children as ReactElement<{ width?: number; height?: number }>, {
            width: 680,
            height: 240,
          })
        : children,
  }
})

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

    expect(screen.getByRole('group', { name: /指数走势/ })).toBeInTheDocument()

    // 图例按指数给窗口涨跌幅，不同点位共用百分比纵轴
    expect(screen.getAllByText('上证指数').length).toBeGreaterThan(0)
    expect(screen.getAllByText('深证成指').length).toBeGreaterThan(0)
    expect(screen.getAllByText('+1.50%').length).toBeGreaterThan(0)
    expect(screen.getAllByText('+4.00%').length).toBeGreaterThan(0)

    expect(screen.getAllByText('11/27').length).toBeGreaterThan(0)
    expect(screen.getAllByText('12/03').length).toBeGreaterThan(0)
    expect(screen.getAllByText('0%').length).toBeGreaterThan(0)
  })

  it('区间筛选只改展示窗口，颜色沿系统 chart 令牌跟随指数', () => {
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

    const near20 = screen.getByRole('button', { name: '近20个交易日' })
    expect(near20).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByText('11/01').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: '近5个交易日' }))
    expect(screen.getByRole('button', { name: '近5个交易日' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('11/01')).toBeNull()
    expect(screen.getAllByText('11/16').length).toBeGreaterThan(0)

    const strokes = Array.from(container.querySelectorAll('.recharts-line-curve')).map((line) =>
      line.getAttribute('stroke'),
    )
    expect(strokes).toEqual(['var(--color-s0)', 'var(--color-s1)'])

    // 系列色映射到系统令牌：chart-1 蓝 / chart-5 琥珀 / chart-4 灰，避开涨跌红绿。
    const styleText = container.querySelector('style')?.textContent ?? ''
    expect(styleText).toContain('--color-s0: var(--chart-1);')
    expect(styleText).toContain('--color-s1: var(--chart-5);')
  })

  it('缺少日期时退回 T-n 标注', () => {
    const undated = index({ dates: undefined })
    render(<IndexTrendChart indices={[undated]} />)

    expect(screen.getAllByText('T-4').length).toBeGreaterThan(0)
    expect(screen.getAllByText('T-0').length).toBeGreaterThan(0)
  })

  it('没有可画的走势时整块留空，不渲染空坐标系', () => {
    const { container, rerender } = render(<IndexTrendChart indices={[]} />)
    expect(container).toBeEmptyDOMElement()

    rerender(<IndexTrendChart indices={[index({ sparkline: [3600] })]} />)
    expect(container).toBeEmptyDOMElement()
  })
})
