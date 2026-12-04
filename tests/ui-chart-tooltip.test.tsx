import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
  }
})

import { ChartContainer, ChartTooltipContent } from '@/components/ui/chart'

function renderTooltip(props: Parameters<typeof ChartTooltipContent>[0]) {
  return render(
    <ChartContainer config={{ count: { label: '信号数', color: 'var(--chart-4)' } }}>
      <div>
        <ChartTooltipContent active indicator="line" {...props} />
      </div>
    </ChartContainer>,
  )
}

describe('ChartTooltipContent', () => {
  it('单序列 line 提示仍显示分类标题，且不把 Recharts 配置透传到 DOM', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Recharts 3 会把 tooltip 配置原样传给自定义 content，旧实现在这里触发未知 DOM 属性警告。
    const rechartsProps = {
      wrapperStyle: { color: 'red' },
      allowEscapeViewBox: { x: false, y: false },
    } as unknown as Parameters<typeof ChartTooltipContent>[0]
    renderTooltip({
      ...rechartsProps,
      label: '半导体设备',
      payload: [{ name: 'count', dataKey: 'count', value: 14, payload: { fill: '#dc2626' } }],
    })

    expect(screen.getByText('半导体设备')).toBeInTheDocument()
    expect(screen.getByText('信号数')).toBeInTheDocument()
    expect(screen.getByText('14')).toBeInTheDocument()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('hideZero 过滤零值行，保留真实的 0 值判断边界', () => {
    renderTooltip({
      hideZero: true,
      label: '政策信号',
      payload: [
        { name: 'positive', dataKey: 'positive', value: 3, payload: {} },
        { name: 'negative', dataKey: 'negative', value: 0, payload: {} },
      ],
    })

    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.queryByText('0')).toBeNull()
  })
})
