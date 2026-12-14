import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 复盘操作必须留在当前路由：replace('/agent?tab=research') 会丢掉 ?edit= 并重挂载页面，
 * 把正在编辑的论点草稿清空；示例日志只读。
 */

const replace = vi.fn()

vi.mock('next/router', () => ({
  useRouter: () => ({ asPath: '/agent?tab=research&edit=thesis-1', pathname: '/agent', push: vi.fn(), replace }),
}))

const { JournalEntryActions } = await import('@/components/cockpit/journal-actions')

afterEach(() => {
  vi.unstubAllGlobals()
  replace.mockReset()
})

const entry = {
  id: 7,
  entryDate: '2026-10-22',
  code: '600519.SH',
  action: 'watch',
  reason: '先观察广度能否回到 50% 以上',
  createdAt: '2026-10-22T08:00:00.000Z',
}

describe('研究日志条目操作', () => {
  it('保存复盘后用 asPath 刷新，保留 ?edit= 与编辑状态', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { id: 7, outcomeNote: '复盘' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    render(<JournalEntryActions entry={entry} />)
    fireEvent.click(screen.getByRole('button', { name: '补记复盘' }))
    fireEvent.change(screen.getByLabelText('复盘备注'), { target: { value: '事后看，等待广度确认是对的' } })
    fireEvent.click(screen.getByRole('button', { name: '保存复盘' }))

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/agent?tab=research&edit=thesis-1', undefined, { scroll: false }))
  })

  it('示例日志只读，不渲染补记与删除操作', () => {
    render(<JournalEntryActions entry={{ ...entry, reason: '【示例】演示数据' }} />)
    expect(screen.getByText('示例日志只读')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '补记复盘' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument()
  })
})
