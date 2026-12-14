import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/router', () => ({
  useRouter: () => ({
    asPath: '/agent?tab=research',
    pathname: '/agent',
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

const { ResearchView } = await import('@/components/cockpit/research-view')
const { getServerSideProps: researchRedirect } = await import('../pages/research')

const originalFetch = global.fetch

beforeEach(() => {
  // 研究面板挂载时会请求复核计划等接口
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

describe('研究合并页', () => {
  it('论点 tab 与问答 tab 各自是路由链接，当前 tab 带 aria-current', () => {
    render(<ResearchView theses={[]} journal={[]} sourceHealth={[]} today="2026-12-14" />)

    expect(screen.getByRole('link', { name: '助手问答' })).toHaveAttribute('href', '/agent')
    expect(screen.getByRole('link', { name: '助手问答' })).not.toHaveAttribute('aria-current')

    const research = screen.getByRole('link', { name: '论点与日记' })
    expect(research).toHaveAttribute('href', '/agent?tab=research')
    expect(research).toHaveAttribute('aria-current', 'page')
  })
})

describe('旧的研究笔记入口', () => {
  it('跳转到研究页的论点 tab，并保留 ?edit=', async () => {
    const result = await researchRedirect({ query: { edit: 'thesis-1' } } as never)
    expect(result).toEqual({
      redirect: {
        destination: '/agent?tab=research&edit=thesis-1',
        permanent: false,
      },
    })
  })

  it('没有 ?edit= 时直接跳转到论点 tab', async () => {
    const result = await researchRedirect({ query: {} } as never)
    expect(result).toEqual({
      redirect: { destination: '/agent?tab=research', permanent: false },
    })
  })
})
