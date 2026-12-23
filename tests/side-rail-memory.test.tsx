import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentActionView } from '@/lib/agent/actions'
import type { AgentMemoryView } from '@/lib/agent/memory'

const deskApiMock = vi.hoisted(() => vi.fn())
vi.mock('@/components/desk/api', () => ({ deskApi: deskApiMock }))

import { SideRail } from '@/components/desk/side-rail'

const VALUE = '研究笔记（2026-12-23，AI制药与创新药方向，长期观察）：定位——AI制药目前是研发效率辅助提升与主题催化，对A股映射有限。\n结论：重点跟踪头部CRO订单变化。'

const memory: AgentMemoryView = {
  id: 'mem-1',
  scope: 'user',
  key: 'ai_pharma_thesis_watch_2026_12',
  value: VALUE,
  confidence: 0.5,
  sourceSessionId: 'sess-1',
  status: 'active',
  createdAt: '2026-12-23T07:55:55.565Z',
  updatedAt: '2026-12-23T07:55:55.565Z',
}

const pendingAction: AgentActionView = {
  id: 'act-1',
  sessionId: 'sess-1',
  type: 'save_memory',
  payload: {
    scope: 'user',
    key: 'ai_pharma_thesis_watch_2026_12',
    value: '研究笔记（2026-12-23）：定位——AI制药目前是研发效率辅助提升。',
  },
  status: 'proposed',
  createdAt: '2026-12-23T07:55:00.000Z',
}

beforeEach(() => {
  deskApiMock.mockReset()
  deskApiMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/agent-actions')) return { actions: [pendingAction] }
    if (url.startsWith('/api/agent-projects')) return { projects: [] }
    if (url.startsWith('/api/agent-memory')) return { memories: [memory] }
    return {}
  })
})

describe('研究台记忆列表', () => {
  it('英文编码键不上界面：列表显示正文派生的中文标题，动作摘要只给中文概述', async () => {
    render(<SideRail />)
    expect(await screen.findByText(/记忆：研究笔记（2026-12-23）：定位——AI制药目前是研发效率辅助提升。/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('ai_pharma_thesis_watch_2026_12')

    fireEvent.click(screen.getByRole('tab', { name: /记忆/ }))
    const toggle = await screen.findByRole('button', { name: /研究笔记（2026-12-23，AI制药与创新药方向，长期观察）/ })
    expect(document.body.textContent).not.toContain('ai_pharma_thesis_watch_2026_12')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('点开记忆可看完整内容与来源，再点收起', async () => {
    render(<SideRail />)
    fireEvent.click(screen.getByRole('tab', { name: /记忆/ }))
    const toggle = await screen.findByRole('button', { name: /研究笔记（2026-12-23，AI制药与创新药方向，长期观察）/ })

    expect(toggle.querySelector('.line-clamp-2')?.textContent).toBe(VALUE)
    expect(toggle).not.toHaveTextContent('由研究助手记录')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle.querySelector('.line-clamp-2')).toBeNull()
    expect(toggle).toHaveTextContent('结论：重点跟踪头部CRO订单变化。')
    expect(toggle).toHaveTextContent('更新于 12/23 15:55 · 由研究助手记录')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle.querySelector('.line-clamp-2')).not.toBeNull()
  })

  it('加载失败时展示错误', async () => {
    deskApiMock.mockRejectedValueOnce(new Error('网络异常'))
    render(<SideRail />)
    await waitFor(() => expect(screen.getByText('网络异常')).toBeInTheDocument())
  })
})
