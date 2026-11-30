import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next/router', () => ({
  useRouter: () => ({
    asPath: '/analysis',
    pathname: '/analysis',
    query: {},
    push: vi.fn(),
    replace: vi.fn(),
  }),
}))

const { default: FocusStocks, countFocusStocks } = await import('@/components/FocusStocks')

const stocks = {
  bullish: [{
    name: '中芯国际',
    code: '688981.SH',
    reasons: [{ text: '国产替代订单验证', stance: 'positive' }],
  }],
  bearish: [{
    name: '长电科技',
    code: null,
    reasons: [{ text: '封测价格承压', stance: 'negative' }],
  }],
  watch: [{
    name: '北方华创',
    code: '002371.SZ',
    reasons: [
      { text: '扩产利好', stance: 'positive' },
      { text: '出口管制风险', stance: 'negative' },
    ],
  }],
}

describe('事件线索重点个股', () => {
  it('平铺展示三个方向分组，不再有折叠入口', () => {
    render(<FocusStocks stocks={stocks} />)

    expect(screen.getByRole('heading', { name: '重点个股' })).toBeInTheDocument()
    // 头部是方向计数标签，不再是可点击的折叠触发器
    expect(screen.queryByRole('button', { name: /重点个股/ })).toBeNull()
    expect(screen.getByText('看涨 1')).toBeInTheDocument()
    expect(screen.getByText('看跌 1')).toBeInTheDocument()
    expect(screen.getByText('待观察 1')).toBeInTheDocument()

    expect(screen.getByRole('heading', { name: '看涨' })).toHaveClass(
      'bg-red-500/10',
      'text-red-700',
    )
    expect(screen.getByRole('heading', { name: '看跌' })).toHaveClass(
      'bg-emerald-500/10',
      'text-emerald-700',
    )
    expect(screen.getByRole('heading', { name: '待观察' })).toHaveClass(
      'bg-amber-500/10',
      'text-amber-700',
    )

    const lists = screen.getAllByRole('list')
    expect(lists).toHaveLength(3)
    lists.forEach((list) => expect(list.tagName).toBe('OL'))

    expect(screen.getByText('国产替代订单验证')).toBeInTheDocument()
    expect(screen.getByText('封测价格承压')).toBeInTheDocument()
    // 待观察给出多空两边依据，并标明倾向
    expect(screen.getByText('偏多')).toBeInTheDocument()
    expect(screen.getByText('偏空')).toBeInTheDocument()
    expect(screen.getByText(/扩产利好/)).toBeInTheDocument()
    expect(screen.getByText(/出口管制风险/)).toBeInTheDocument()
  })

  it('股票名可跳转行情页，每只股票右侧都可直接加入自选', async () => {
    const originalFetch = global.fetch
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 201,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ data: [] }),
    }))
    global.fetch = fetchMock as unknown as typeof fetch

    try {
      render(<FocusStocks stocks={stocks} />)

      expect(screen.getByRole('link', { name: '中芯国际' })).toHaveAttribute(
        'href',
        '/stock/688981.SH',
      )
      expect(screen.queryByRole('link', { name: '长电科技' })).toBeNull()
      expect(screen.getByRole('button', { name: '将北方华创添加为自选' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '将中芯国际添加为自选' }))

      await screen.findByRole('button', { name: '中芯国际已在自选中' })
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toContain('/api/cockpit/watchlist')
      expect(init.method).toBe('POST')
      expect(JSON.parse(String(init.body))).toEqual({ code: '688981.SH' })

      // 缺代码时保留禁用入口并说明原因
      expect(
        screen.getByRole('button', { name: '长电科技缺少股票代码，无法加入自选' }),
      ).toBeDisabled()
    } finally {
      global.fetch = originalFetch
    }
  })

  it('空方向不显示；缺少依据时有兜底说明', () => {
    render(<FocusStocks stocks={{ bearish: [{ name: '无依据公司', code: null }] }} />)

    expect(screen.getByText('看跌 1')).toBeInTheDocument()
    expect(screen.queryByText(/看涨/)).toBeNull()
    expect(screen.getAllByRole('list')).toHaveLength(1)
    expect(screen.getByText(/暂无分析摘要/)).toBeInTheDocument()
  })

  it('同一方向依据相同的个股合并为一行，依据只显示一次且各自保留加入自选', () => {
    render(
      <FocusStocks
        stocks={{
          bullish: [
            { name: '甲公司', code: '000001.SZ', reasons: [{ text: '政策利好', stance: 'positive' }] },
            { name: '乙公司', code: '000002.SZ', reasons: [{ text: '政策利好', stance: 'positive' }] },
            { name: '丙公司', code: '000003.SZ', reasons: [{ text: '订单增长', stance: 'positive' }] },
          ],
        }}
      />,
    )

    expect(screen.getByText('看涨 3')).toBeInTheDocument()
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getAllByText('政策利好')).toHaveLength(1)
    expect(screen.getByText('订单增长')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '甲公司' })).toHaveAttribute('href', '/stock/000001.SZ')
    expect(screen.getByRole('link', { name: '乙公司' })).toHaveAttribute('href', '/stock/000002.SZ')
    expect(screen.getByRole('button', { name: '将甲公司添加为自选' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '将乙公司添加为自选' })).toBeInTheDocument()
  })

  it('待观察的多空依据仅顺序不同也视为相同，合并后仍逐个保留自选入口', () => {
    render(
      <FocusStocks
        stocks={{
          watch: [
            {
              name: '甲公司',
              code: null,
              reasons: [
                { text: '订单增长', stance: 'positive' },
                { text: '价格承压', stance: 'negative' },
              ],
            },
            {
              name: '乙公司',
              code: null,
              reasons: [
                { text: '价格承压', stance: 'negative' },
                { text: '订单增长', stance: 'positive' },
              ],
            },
          ],
        }}
      />,
    )

    expect(screen.getByText('待观察 2')).toBeInTheDocument()
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getAllByText('订单增长')).toHaveLength(1)
    expect(screen.getAllByText(/价格承压/)).toHaveLength(1)
    expect(screen.getAllByText('偏多')).toHaveLength(1)
    expect(screen.getAllByText('偏空')).toHaveLength(1)
    expect(screen.getByRole('button', { name: '甲公司缺少股票代码，无法加入自选' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '乙公司缺少股票代码，无法加入自选' })).toBeDisabled()
  })

  it('同一方向没有依据的个股也合并为一行，兜底说明不重复', () => {
    render(
      <FocusStocks
        stocks={{
          bearish: [
            { name: '甲公司', code: null },
            { name: '乙公司', code: null },
          ],
        }}
      />,
    )

    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getAllByText(/暂无分析摘要/)).toHaveLength(1)
    expect(screen.getByRole('button', { name: '甲公司缺少股票代码，无法加入自选' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '乙公司缺少股票代码，无法加入自选' })).toBeDisabled()
  })

  it('股票数量按三个方向合计', () => {
    expect(countFocusStocks(stocks)).toBe(3)
    expect(countFocusStocks({ watch: [{ name: '甲', code: null }] })).toBe(1)
    expect(countFocusStocks(undefined)).toBe(0)
  })
})
