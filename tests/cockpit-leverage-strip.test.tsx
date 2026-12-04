import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { LeverageView } from '@/lib/cockpit/types'
import LeverageStrip from '@/components/cockpit/leverage-strip'

function makeView(overrides: Partial<LeverageView> = {}): LeverageView {
  return {
    asOf: '2026-11-27',
    asOfLag: 1,
    totalBalance: 21437.36,
    financingBalance: 21142.52,
    securitiesBalance: 294.84,
    securitiesSharePct: 1.38,
    totalPctOfCirculating: 2.44,
    financingPctOfCirculating: 2.4,
    percentile3y: 78,
    change5d: 0.8,
    change20d: 1.2,
    financingBuy: 1839.01,
    financingBuy20dAvg: 1947,
    financingBuyVs20dAvg: -5.5,
    financingBuyRatio: 7.9,
    series: Array.from({ length: 20 }, (_, index) => ({
      date: `2026-11-${String(index + 1).padStart(2, '0')}`,
      value: 20000 + index * 75,
    })),
    stale: false,
    source: {
      id: 'eastmoney_margin',
      name: '东方财富（两融汇总）',
      tier: 2,
      asOf: '2026-11-27',
    },
    ...overrides,
  }
}

describe('今日面板 · 杠杆温度', () => {
  it('展示截至日期、核心指标与数据源，缺数不显示为 0', () => {
    const { container } = render(<LeverageStrip view={makeView()} />)

    expect(screen.getByRole('heading', { name: '杠杆温度' })).toBeTruthy()
    expect(screen.getByText('截至 11-27（T-1）')).toBeTruthy()
    expect(screen.getByText('2.14 万亿')).toBeTruthy()
    expect(screen.getByText(/两融占流通市值 2\.44% · 近 3 年 78% 分位/)).toBeTruthy()
    expect(screen.getByText('1,839 亿')).toBeTruthy()
    expect(screen.getByText(/占两市成交额 7\.9%/)).toBeTruthy()
    expect(screen.getByText(/前 20 日均 1,947 亿/)).toBeTruthy()
    expect(screen.getByText('东方财富（两融汇总）')).toBeTruthy()
    expect(screen.getByText('融券余额')).toBeTruthy()
    expect(screen.getByText('295 亿')).toBeTruthy()

    // 杠杆走势用中性色，不套涨跌红绿
    const spark = container.querySelector('.ck-spark')
    expect(spark).toHaveClass('ck-spark-neutral')
    expect(spark).not.toHaveClass('ck-up')
    expect(spark).not.toHaveClass('ck-down')
    expect(spark).toHaveAttribute('aria-label', expect.stringContaining('两融余额近 20 个交易日走势'))
    expect(screen.queryByText(/涨跌幅：/)).toBeNull()
  })

  it('走势标题按实际序列长度标注，不写死 20 日', () => {
    const base = makeView()
    const { container } = render(<LeverageStrip view={{ ...base, series: base.series.slice(-3) }} />)

    expect(screen.getByText('3 日走势')).toBeTruthy()
    expect(screen.queryByText('20 日走势')).toBeNull()
    expect(container.querySelector('.ck-spark')).toHaveAttribute(
      'aria-label',
      expect.stringContaining('两融余额近 3 个交易日走势'),
    )
  })

  it('同日成交额缺失时显示破折号并说明口径', () => {
    render(<LeverageStrip view={makeView({ financingBuyRatio: null })} />)

    expect(screen.getByText('占两市成交额 —')).toBeTruthy()
    expect(screen.getByText(/同日两市成交额尚未入库，融资买入占比暂不计算/)).toBeTruthy()
  })

  it('数据滞后时标出 T-N 与滞后徽标', () => {
    render(<LeverageStrip view={makeView({ asOfLag: 2, stale: true, change20d: -1.4 })} />)

    expect(screen.getByText(/截至 11-27（T-2）/)).toBeTruthy()
    expect(screen.getByText('数据滞后')).toBeTruthy()
    expect(screen.getByText('20 日变化 -1.40%')).toBeTruthy()
  })

  it('没有入库数据时明确空态，不伪造数字', () => {
    render(<LeverageStrip view={null} />)

    expect(screen.getByText('暂无数据')).toBeTruthy()
    expect(screen.getByText(/不做估算，也不显示为 0/)).toBeTruthy()
    expect(screen.queryByText('2.14 万亿')).toBeNull()
  })
})
