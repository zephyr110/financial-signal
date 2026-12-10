import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 详情页的 SSG 快照可能落后一小时；挂载后必须 no-store 补拉一次，
 * 有数据时不能闪整页 loading。
 */

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  router: { isReady: true, query: { id: '7' } as Record<string, unknown> },
}))

vi.mock('next/router', () => ({ useRouter: () => mocks.router }))
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}))
vi.mock('../components/app-shell', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('../components/SignalDetail', () => ({
  default: ({ signal }: { signal: { summary?: string } }) => (
    <div data-testid="detail">{signal?.summary}</div>
  ),
}))
vi.mock('../components/ErrorBanner', () => ({
  default: ({ message }: { message: string }) => <div>{message}</div>,
}))
vi.mock('../lib/db', () => ({
  getSignalById: vi.fn(),
  getHighScoreSignals: vi.fn(),
  getRelatedSignals: vi.fn(),
  getBacktestByIndustry: vi.fn(),
}))
vi.mock('@/lib/http/client', () => {
  class HttpError extends Error {
    status: number
    constructor(message: string, status = 0) {
      super(message)
      this.status = status
    }
  }
  return { http: { get: mocks.get }, HttpError }
})

import SignalPage from '../pages/signal/[id]'

const ssgData = {
  signal: { id: 7, summary: '一小时前的摘要' },
  related: [],
  backtest: [],
}

beforeEach(() => {
  mocks.get.mockReset()
})

describe('信号详情页', () => {
  it('有 SSG 数据也补拉最新详情，不显示整页加载', async () => {
    mocks.get.mockResolvedValue({
      signal: { id: 7, summary: '最新摘要' },
      related: [],
      backtest: [],
    })

    render(<SignalPage data={ssgData} error={null} />)

    expect(mocks.get).toHaveBeenCalledWith('/api/signal/7', { cache: 'no-store' })
    expect(screen.queryByText('加载中…')).not.toBeInTheDocument()
    expect(await screen.findByText('最新摘要')).toBeInTheDocument()
  })
})
