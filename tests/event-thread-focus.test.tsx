import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { default: EventThreadList } = await import('@/components/EventThreadList')

const threads = [
  {
    id: 101,
    title: '另一条线索',
    stage: 'early',
    confidence: 'medium',
    narrative: '另一条线索的叙述',
    news_ids: [1],
    watch_points: ['其他观察点'],
  },
  {
    id: 102,
    title: '目标线索',
    stage: 'brewing',
    confidence: 'high',
    narrative: '目标线索的叙述',
    news_ids: [2],
    watch_points: ['目标观察点'],
  },
]

const scrollIntoView = vi.fn()

beforeEach(() => {
  scrollIntoView.mockClear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: scrollIntoView,
  })
})

describe('事件线索定位', () => {
  it('从详情返回时自动展开目标线索、高亮并滚动到可视区域', async () => {
    render(<EventThreadList threads={threads} focusThreadId="102" />)

    const target = screen.getByRole('button', { name: /目标线索/ })
    expect(target).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('目标观察点')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /另一条线索/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(target.closest('[data-located="true"]')).not.toBeNull()

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1))
  })

  it('未携带目标 id 时保持折叠且不滚动', async () => {
    render(<EventThreadList threads={threads} />)

    expect(screen.getByRole('button', { name: /目标线索/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    // 折叠态内容仍留在 DOM 里做高度动画，但必须被 inert 隔离
    expect(screen.getByText('目标观察点').closest('[inert]')).not.toBeNull()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })
})
