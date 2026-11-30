import { render, screen } from '@testing-library/react'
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

const { default: FollowUpSection } = await import('@/components/FollowUpSection')

const watchPoints = ['关注二期产能落地公告', '跟踪上游硅料价格']
const focusStocks = {
  bullish: [{
    name: '中芯国际',
    code: '688981.SH',
    reasons: [{ text: '国产替代订单验证', stance: 'positive' }],
  }],
}

describe('后续关注模块', () => {
  it('列表布局平铺观察点与重点个股，不再嵌套折叠面板', () => {
    const { container } = render(
      <FollowUpSection watchPoints={watchPoints} focusStocks={focusStocks} />,
    )

    expect(screen.getByRole('heading', { name: '观察点' })).toBeInTheDocument()
    expect(screen.getByText('关注二期产能落地公告')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '重点个股' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /重点个股/ })).toBeNull()
    expect(container.firstChild).toHaveClass('space-y-3')
  })

  it('观察点圆点按首行文字光学居中，且不参与无障碍朗读', () => {
    render(<FollowUpSection watchPoints={watchPoints} />)

    const item = screen.getByText('关注二期产能落地公告').closest('li')
    expect(item).toHaveClass('items-start')
    const dot = (item as HTMLElement).querySelector('span[aria-hidden="true"]')
    expect(dot).toHaveClass('mt-[0.55em]', 'size-1.5', 'rounded-full', 'shrink-0')
  })

  it('详情页左右分栏：观察点在左，重点个股在右，窄屏回落单列', () => {
    const { container } = render(
      <FollowUpSection watchPoints={watchPoints} focusStocks={focusStocks} layout="split" />,
    )

    const grid = container.firstChild as HTMLElement
    expect(grid).toHaveClass('md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.25fr)]')
    const watchSection = screen.getByRole('heading', { name: '观察点' }).closest('section')
    expect(watchSection).toHaveClass('md:border-r')
  })

  it('只有观察点或只有个股时保持单列；两者皆空时不渲染', () => {
    const { container: watchOnly } = render(<FollowUpSection watchPoints={watchPoints} layout="split" />)
    expect((watchOnly.firstChild as HTMLElement)).toHaveClass('space-y-3')

    const { container: stocksOnly } = render(
      <FollowUpSection focusStocks={focusStocks} layout="split" />,
    )
    expect((stocksOnly.firstChild as HTMLElement)).toHaveClass('space-y-3')

    const { container: empty } = render(<FollowUpSection />)
    expect(empty.firstChild).toBeNull()
  })
})
