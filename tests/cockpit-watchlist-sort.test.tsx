import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WatchlistItem } from '@/lib/cockpit/types'
import {
  groupWatchlistItems,
  sortWatchlistItems,
  UNCATEGORIZED_INDUSTRY,
} from '@/lib/cockpit/watchlist-sort'

vi.mock('next/router', () => ({
  useRouter: () => ({
    asPath: '/watchlist',
    pathname: '/watchlist',
    query: {},
    push: vi.fn(),
    replace: vi.fn(),
  }),
}))

vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn(), resolvedTheme: 'light' }),
}))

// jsdom 缺 window.matchMedia（ui/sidebar 的 use-mobile 依赖），给最小桩
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}

const { default: WatchlistPage } = await import('../pages/watchlist')

const items: WatchlistItem[] = [
  { code: '600000.SH', name: '浦发银行', price: 10, changePct: -1.2, sparkline: [], industry: '银行' },
  { code: '600519.SH', name: '贵州茅台', price: 1500, changePct: 2.5, sparkline: [], industry: '白酒' },
  { code: '000001.SZ', name: '平安银行', price: null, changePct: null, sparkline: [], industry: '银行' },
  { code: '000002.SZ', name: '万科A', price: 8, changePct: 0.4, sparkline: [], industry: '房地产' },
]

const industryItems: WatchlistItem[] = [
  ...items,
  { code: '600036.SH', name: '招商银行', price: 32, changePct: 1.8, sparkline: [], industry: '银行' },
  { code: '300750.SZ', name: '宁德时代', price: 180, changePct: 1.1, sparkline: [] },
]

const originalFetch = global.fetch

beforeEach(() => {
  // AppShell / AppSidebar 挂载时会请求 /api/auth/me
  global.fetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({}),
  })) as unknown as typeof fetch
})

afterEach(() => {
  global.fetch = originalFetch
  vi.restoreAllMocks()
})

const renderedCodes = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('.ck-watch-code > span:first-child')).map(
    (node) => node.textContent,
  )

describe('自选涨跌幅排序', () => {
  it('涨幅榜从高到低，跌幅榜从低到高，缺涨跌幅的始终排最后', () => {
    expect(sortWatchlistItems(items, 'default')).toEqual(items)
    expect(sortWatchlistItems(items, 'change-desc').map((item) => item.code)).toEqual([
      '600519.SH',
      '000002.SZ',
      '600000.SH',
      '000001.SZ',
    ])
    expect(sortWatchlistItems(items, 'change-asc').map((item) => item.code)).toEqual([
      '600000.SH',
      '000002.SZ',
      '600519.SH',
      '000001.SZ',
    ])
  })

  it('排序不修改入参数组', () => {
    const original = items.map((item) => item.code)
    sortWatchlistItems(items, 'change-desc')
    sortWatchlistItems(items, 'change-asc')
    expect(items.map((item) => item.code)).toEqual(original)
  })

  it('点击涨幅榜/跌幅榜后列表顺序随之变化', () => {
    const { container } = render(<WatchlistPage items={items} sourceHealth={[]} />)
    expect(renderedCodes(container)).toEqual(items.map((item) => item.code))

    const desc = screen.getByRole('button', { name: '按涨跌幅从高到低排序' })
    fireEvent.click(desc)
    expect(desc).toHaveAttribute('aria-pressed', 'true')
    expect(renderedCodes(container)).toEqual([
      '600519.SH',
      '000002.SZ',
      '600000.SH',
      '000001.SZ',
    ])

    fireEvent.click(screen.getByRole('button', { name: '按涨跌幅从低到高排序' }))
    expect(renderedCodes(container)).toEqual([
      '600000.SH',
      '000002.SZ',
      '600519.SH',
      '000001.SZ',
    ])

    fireEvent.click(screen.getByRole('button', { name: '按默认顺序排列' }))
    expect(renderedCodes(container)).toEqual(items.map((item) => item.code))
  })

  it('只有一只自选时不显示排序控件', () => {
    render(<WatchlistPage items={[items[1]]} sourceHealth={[]} />)
    expect(screen.queryByRole('group', { name: '自选个股排序' })).toBeNull()
  })
})

describe('自选行业板块分组', () => {
  it('组数多的在前，组内保持输入顺序，未分类垫底', () => {
    const groups = groupWatchlistItems([
      items[1],
      items[0],
      { code: '300750.SZ', name: '宁德时代', price: null, changePct: null, sparkline: [] },
      items[2],
      { code: '600276.SH', name: '恒瑞医药', price: null, changePct: null, sparkline: [], industry: '  ' },
    ])
    expect(groups.map((group) => group.industry)).toEqual(['银行', '白酒', UNCATEGORIZED_INDUSTRY])
    expect(groups[0].items.map((item) => item.code)).toEqual(['600000.SH', '000001.SZ'])
    expect(groups[1].items.map((item) => item.code)).toEqual(['600519.SH'])
    expect(groups[2].items.map((item) => item.code)).toEqual(['300750.SZ', '600276.SH'])
  })

  it('同数量行业按名称排序，空列表不产生分组', () => {
    const groups = groupWatchlistItems([items[2], items[0], items[1]])
    expect(groups.map((group) => group.industry)).toEqual(['银行', '白酒'])
    expect(groupWatchlistItems([])).toEqual([])
  })

  it('切换到行业分组后按板块分段展示，再切回平铺列表', () => {
    const { container } = render(<WatchlistPage items={industryItems} sourceHealth={[]} />)
    expect(container.querySelector('.ck-watch-groups')).toBeNull()
    expect(renderedCodes(container)).toEqual(industryItems.map((item) => item.code))

    fireEvent.click(screen.getByRole('button', { name: '按行业板块分组' }))
    expect(screen.getByRole('button', { name: '按行业板块分组' })).toHaveAttribute('aria-pressed', 'true')
    const headings = Array.from(container.querySelectorAll('.ck-watch-group-title')).map(
      (node) => node.textContent,
    )
    expect(headings).toEqual(['银行', '白酒', '房地产', UNCATEGORIZED_INDUSTRY])
    expect(renderedCodes(container)).toEqual([
      '600000.SH',
      '000001.SZ',
      '600036.SH',
      '600519.SH',
      '000002.SZ',
      '300750.SZ',
    ])
    expect(container.querySelectorAll('.ck-watch-group-count')[0].textContent).toBe('3 只')

    fireEvent.click(screen.getByRole('button', { name: '平铺展示，不分组' }))
    expect(container.querySelector('.ck-watch-groups')).toBeNull()
    expect(renderedCodes(container)).toEqual(industryItems.map((item) => item.code))
  })

  it('分组状态下删到只剩一只时，工具栏仍能切回平铺', () => {
    const { container, rerender } = render(
      <WatchlistPage items={[items[0], items[1]]} sourceHealth={[]} />,
    )
    fireEvent.click(screen.getByRole('button', { name: '按行业板块分组' }))
    expect(container.querySelector('.ck-watch-groups')).not.toBeNull()

    rerender(<WatchlistPage items={[items[1]]} sourceHealth={[]} />)
    expect(container.querySelector('.ck-watch-groups')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '平铺展示，不分组' }))
    expect(container.querySelector('.ck-watch-groups')).toBeNull()
  })

  it('排序在分组内同样生效', () => {
    const { container } = render(<WatchlistPage items={industryItems} sourceHealth={[]} />)
    fireEvent.click(screen.getByRole('button', { name: '按涨跌幅从高到低排序' }))
    fireEvent.click(screen.getByRole('button', { name: '按行业板块分组' }))
    const bankCodes = Array.from(
      container.querySelectorAll('.ck-watch-group')[0].querySelectorAll('.ck-watch-code > span:first-child'),
    ).map((node) => node.textContent)
    expect(bankCodes).toEqual(['600036.SH', '600000.SH', '000001.SZ'])
  })
})
