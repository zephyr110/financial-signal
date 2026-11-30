import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type {
  Breadth,
  DataQualityItem,
  MarketIndex,
  SourceHealth,
  SourceRef,
  Turnover,
} from '@/lib/cockpit/types'
import {
  BriefQualityList,
  DeltaValue,
  Disclosure,
  SourceHealthRail,
  Sparkline,
} from '@/components/cockpit/bits'
import { briefQualityHint, sourceHealthHint } from '@/lib/cockpit/format'
import { IndexTrendTable, MarketSnapshot } from '@/components/cockpit/market-pulse'

const source: SourceRef = {
  id: 'test-source',
  name: '测试源',
  tier: 1,
  asOf: '2026-10-22',
}

describe('cockpit bits', () => {
  it('Disclosure 的标题保留为真实 heading，可用 H 键导航', () => {
    render(
      <Disclosure
        title="行情、广度与成交明细"
        hint="指数走势"
        headingLevel={2}
        id="market-pulse-title"
        summaryLabel="行情、广度与成交明细，指数走势"
      >
        <p>正文</p>
      </Disclosure>,
    )
    const heading = screen.getByRole('heading', { level: 2, name: '行情、广度与成交明细' })
    expect(heading).toHaveAttribute('id', 'market-pulse-title')
    expect(screen.getByText('正文')).toBeInTheDocument()
  })

  it('缺失涨跌停统计时显示破折号，不画成 0', async () => {
    const breadth: Breadth = {
      up: 10,
      flat: 2,
      down: 5,
      limitUp: 0,
      limitDown: 0,
      limitUpDownAvailable: false,
      source,
    }
    const turnover: Turnover = { value: 1000, changePct: 1.2, source }
    const { container } = render(
      <MarketSnapshot indices={[]} breadth={breadth} turnover={turnover} />,
    )
    const breakdown = container.querySelector('.ck-snapshot-breakdown')
    expect(breakdown?.textContent).toContain('涨停 — / 跌停 —')
    // 原生 title 已全局禁用，缺口说明必须仍能通过 Tooltip 取到
    expect(breakdown).not.toHaveAttribute('title')
    fireEvent.focus(breakdown as Element)
    expect(await screen.findByText('本次未取到涨跌停统计')).toBeInTheDocument()
  })
})

describe('IndexTrendTable', () => {
  it('平铺展示最近五个交易日收盘，不再折叠', () => {
    const index: MarketIndex = {
      code: '000001.SH',
      name: '上证指数',
      close: 3000,
      changePct: 1.2,
      sparkline: [2900, 2910, 2920, 2930, 3000],
      source,
    }
    const { container } = render(<IndexTrendTable indices={[index]} />)
    expect(container.querySelector('details')).toBeNull()
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'T-0' })).toBeInTheDocument()
    expect(screen.getByText('2900.00')).toBeInTheDocument()
    expect(screen.getByText('3000.00')).toBeInTheDocument()
  })

  it('不足五个交易日时补破折号，不伪造历史值', () => {
    const index: MarketIndex = {
      code: '399001.SZ',
      name: '深证成指',
      close: 10000,
      changePct: -0.5,
      sparkline: [9950, 10000],
      source,
    }
    render(<IndexTrendTable indices={[index]} />)
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3)
  })

  it('没有任何走势数据时不渲染空表', () => {
    const { container } = render(<IndexTrendTable indices={[]} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('DeltaValue', () => {
  it('无数据时保留可读文本，不只留图标', () => {
    render(<DeltaValue value={null} />)
    expect(screen.getByText('无涨跌数据')).toBeInTheDocument()
  })

  it('有数据时读屏能听到涨跌幅前缀', () => {
    render(<DeltaValue value={1.23} />)
    expect(screen.getByText('涨跌幅：')).toBeInTheDocument()
    expect(screen.getByText('+1.23%')).toBeInTheDocument()
  })
})

describe('Sparkline', () => {
  it('颜色跟随当日涨跌幅，区间整体上涨也按当日下跌显示绿色', () => {
    const { container } = render(
      <Sparkline values={[10, 11, 12, 13]} changePct={-12.39} label="近 4 个交易日走势" />,
    )
    expect(container.querySelector('.ck-spark')).toHaveClass('ck-down')
  })

  it('没有当日涨跌幅时回退到区间首尾方向', () => {
    const { container } = render(<Sparkline values={[10, 11, 12]} label="近 3 个交易日走势" />)
    expect(container.querySelector('.ck-spark')).toHaveClass('ck-up')
  })
})

describe('数据源状态', () => {
  const health = (status: SourceHealth['status'], id: string, message?: string): SourceHealth => ({
    id,
    name: `源 ${id}`,
    tier: 1,
    status,
    message,
  })

  it('未接入不计入正常分母', () => {
    expect(sourceHealthHint([
      health('ok', 'a'),
      health('inactive', 'b', '尚未接入'),
    ])).toBe('1/1 正常 · 1 未接入')
    expect(sourceHealthHint([health('inactive', 'b')])).toBe('尚未接入')
  })

  it('不截断来源，并展示未接入的具体原因', () => {
    const sources = Array.from({ length: 8 }, (_, index) =>
      health(index === 7 ? 'inactive' : 'ok', String(index), index === 7 ? '未配置 token' : undefined),
    )
    render(<SourceHealthRail sources={sources} />)
    expect(screen.getByText(/源 7/)).toBeInTheDocument()
    expect(screen.getByText(/未配置 token/)).toBeInTheDocument()
  })

  it('与状态同义的未接入说明不重复', () => {
    render(<SourceHealthRail sources={[health('inactive', 'b', '尚未接入')]} />)
    expect(screen.queryByText(/尚未接入/)).toBeNull()
    expect(screen.getByText(/未接入/)).toBeInTheDocument()
  })

  it('示例库的默认未接入长句也不重复展示', () => {
    const message = '适配器尚未接入，等待官方接口验证'
    render(<SourceHealthRail sources={[health('inactive', 'b', message)]} />)
    expect(screen.queryByText(new RegExp(message))).toBeNull()
  })

  it('简报快照的异常进入折叠摘要', () => {
    const items: DataQualityItem[] = [
      { id: 'tushare', name: 'Tushare Pro', tier: 1, status: 'stale' },
      { id: 'sse', name: '上海证券交易所', tier: 0, status: 'ok' },
    ]
    expect(briefQualityHint(items)).toBe('简报 1 项需注意')
    expect(briefQualityHint([])).toBe('')
  })
})

describe('简报数据质量快照', () => {
  it('展示生成简报时的来源、状态与说明', () => {
    const items: DataQualityItem[] = [
      {
        id: 'tushare',
        name: 'Tushare Pro',
        tier: 1,
        status: 'stale',
        asOf: '2026-11-07T07:00:00Z',
        message: '最近一次同步失败',
      },
      { id: 'sse', name: '上海证券交易所', tier: 0, status: 'inactive', message: '尚未接入' },
      {
        id: 'csrc',
        name: '中国证监会',
        tier: 0,
        status: 'inactive',
        message: '适配器尚未接入，等待官方接口验证',
      },
    ]
    render(<BriefQualityList items={items} />)
    expect(screen.getByRole('heading', { level: 3, name: '本期简报数据质量' })).toBeInTheDocument()
    expect(screen.getByText(/生成简报时的来源快照/)).toBeInTheDocument()
    expect(screen.getByText(/最近一次同步失败/)).toBeInTheDocument()
    expect(screen.queryByText(/适配器尚未接入/)).toBeNull()
  })

  it('空快照不渲染', () => {
    const { container } = render(<BriefQualityList items={[]} />)
    expect(container).toBeEmptyDOMElement()
  })
})
