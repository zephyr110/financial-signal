import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SourceHealth } from '@/lib/cockpit/types'

vi.mock('next/router', () => ({
  useRouter: () => ({
    asPath: '/today',
    pathname: '/today',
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

const { CockpitShell } = await import('@/components/cockpit/cockpit-shell')
const { SourceHealthSection } = await import('@/components/cockpit/source-health-section')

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

const health = (status: SourceHealth['status'], id: string): SourceHealth => ({
  id,
  name: `源 ${id}`,
  tier: 1,
  status,
})

describe('数据源状态收口', () => {
  it('任务中心模块给出摘要并列出各来源，可被页脚链接定位', () => {
    const { container } = render(
      <SourceHealthSection sources={[health('ok', 'a'), health('stale', 'b'), health('inactive', 'c')]} />,
    )
    expect(screen.getByRole('heading', { level: 2, name: '数据源状态' })).toBeInTheDocument()
    expect(screen.getByText(/1 个需注意/)).toBeInTheDocument()
    expect(screen.getByText(/源 b/)).toBeInTheDocument()
    expect(container.querySelector('#source-health')).toHaveClass('scroll-mt-24')
  })

  it('全部正常或仅未接入时页脚不显示告警，也不再重复渲染来源列表', () => {
    render(
      <CockpitShell title="自选" sourceHealth={[health('ok', 'a'), health('inactive', 'b')]}>
        <p>正文</p>
      </CockpitShell>,
    )
    expect(screen.getByText('正文')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /查看数据源状态/ })).toBeNull()
    expect(screen.queryByText(/源 a/)).toBeNull()
  })

  it('出现异常或滞后时页脚给出告警行并链接到任务中心模块', () => {
    render(
      <CockpitShell title="自选" sourceHealth={[health('ok', 'a'), health('stale', 'b'), health('error', 'c')]}>
        <p>正文</p>
      </CockpitShell>,
    )
    expect(screen.getByText('2 个数据源需注意')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /查看数据源状态/ })).toHaveAttribute('href', '/tasks#source-health')
    expect(screen.queryByText(/源 b/)).toBeNull()
  })

  it('示例数据也给出页脚告警', () => {
    render(
      <CockpitShell title="自选" sourceHealth={[health('demo', 'a')]}>
        <p>正文</p>
      </CockpitShell>,
    )
    expect(screen.getByText('数据源含示例数据')).toBeInTheDocument()
  })
})
