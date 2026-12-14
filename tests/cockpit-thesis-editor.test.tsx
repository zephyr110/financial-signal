import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 编辑论点时证据行必须保留 observedAt，且删除中间行后稳定的行 key
 * 不能把焦点与输入内容错位到另一条证据。
 */

const replace = vi.fn()

vi.mock('next/router', () => ({
  useRouter: () => ({ asPath: '/agent?tab=research&edit=thesis-1', pathname: '/agent', push: vi.fn(), replace }),
}))

const { ThesisComposer } = await import('@/components/cockpit/thesis-editor')

const thesis = {
  id: 'thesis-1',
  code: '600519.SH',
  name: '贵州茅台',
  title: '高端白酒需求韧性',
  claim: '批价企稳后需求延续',
  horizon: '3 个月',
  status: 'active' as const,
  confidence: '中' as const,
  invalidation: ['批价连续两周下跌'],
  supportCount: 2,
  opposeCount: 1,
  evidence: [
    { id: 11, direction: 'support' as const, summary: '证据 A', sourceDocumentId: 'doc-a', observedAt: '2026-10-20' },
    { id: 12, direction: 'support' as const, summary: '证据 B', observedAt: '2026-10-21' },
    { id: 13, direction: 'oppose' as const, summary: '证据 C', observedAt: '2026-10-22' },
  ],
}

afterEach(() => {
  vi.unstubAllGlobals()
  replace.mockReset()
})

describe('论点编辑器证据行', () => {
  it('保存时原样带回每条证据的 observedAt', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    render(<ThesisComposer initial={thesis} />)
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/cockpit/theses'))
    const body = JSON.parse(String(call?.[1]?.body))
    expect(body.evidence.map((item: { observedAt?: string }) => item.observedAt))
      .toEqual(['2026-10-20', '2026-10-21', '2026-10-22'])
  })

  it('删除首行后焦点仍停在同一条证据上', () => {
    render(<ThesisComposer initial={thesis} />)
    const inputB = screen.getByDisplayValue('证据 B')
    inputB.focus()
    expect(document.activeElement).toBe(inputB)

    fireEvent.click(screen.getAllByRole('button', { name: '移除' })[0])

    // 下标作 key 时焦点节点会被复用给「证据 C」；稳定 key 下 B 的节点保留。
    expect(screen.getByDisplayValue('证据 B')).toBe(document.activeElement)
    expect(screen.getAllByDisplayValue(/证据 [BC]/)).toHaveLength(2)
  })
})
