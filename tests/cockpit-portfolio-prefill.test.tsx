import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const routerState = vi.hoisted(() => ({
  query: {} as Record<string, string | string[]>,
}))

vi.mock('next/router', () => ({
  useRouter: () => ({
    asPath: '/watchlist?tab=portfolio',
    pathname: '/watchlist',
    query: routerState.query,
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
const { getServerSideProps: portfolioRedirect } = await import('../pages/portfolio')

const originalFetch = global.fetch

beforeEach(() => {
  routerState.query = {}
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

describe('自选与持仓合并页的持仓 tab', () => {
  it('?add= 会自动展开录入表单并预填股票代码', () => {
    routerState.query = { add: '600519.SH' }
    const { container } = render(
      <WatchlistPage tab="portfolio" items={[]} portfolio={null} sourceHealth={[]} />,
    )

    expect(screen.getByLabelText('股票代码')).toHaveValue('600519.SH')
    const disclosure = container.querySelector('[data-ck-disclosure]')
    expect(disclosure).toHaveClass('is-open')
  })

  it('没有 ?add= 时表单保持收起，代码为空', () => {
    const { container } = render(
      <WatchlistPage tab="portfolio" items={[]} portfolio={null} sourceHealth={[]} />,
    )

    expect(screen.getByLabelText('股票代码')).toHaveValue('')
    const disclosure = container.querySelector('[data-ck-disclosure]')
    expect(disclosure).not.toHaveClass('is-open')
  })

  it('两个 tab 各自是路由链接，当前 tab 带 aria-current', () => {
    render(<WatchlistPage tab="portfolio" items={[]} portfolio={null} sourceHealth={[]} />)
    expect(screen.getByRole('link', { name: '持仓' })).toHaveAttribute(
      'href',
      '/watchlist?tab=portfolio',
    )
    expect(screen.getByRole('link', { name: '持仓' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: '自选' })).toHaveAttribute('href', '/watchlist')
    expect(screen.getByRole('link', { name: '自选' })).not.toHaveAttribute('aria-current')
  })

  it('默认展示自选 tab', () => {
    render(<WatchlistPage items={[]} sourceHealth={[]} />)
    expect(screen.getByRole('link', { name: '自选' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByText('添加自选个股')).toBeTruthy()
  })
})

describe('旧的持仓入口', () => {
  it('跳转到合并页的持仓 tab，并保留 ?add=', async () => {
    const result = await portfolioRedirect({
      query: { add: '600519.SH' },
    } as never)
    expect(result).toEqual({
      redirect: {
        destination: '/watchlist?tab=portfolio&add=600519.SH',
        permanent: false,
      },
    })
  })

  it('没有 ?add= 时直接跳转到持仓 tab', async () => {
    const result = await portfolioRedirect({ query: {} } as never)
    expect(result).toEqual({
      redirect: { destination: '/watchlist?tab=portfolio', permanent: false },
    })
  })
})
