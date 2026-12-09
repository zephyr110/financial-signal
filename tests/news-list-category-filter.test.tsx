import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import NewsList from '@/components/NewsList'

function makeItem(id: number, category?: string, text = `快讯 ${id}`) {
  return {
    id,
    rich_text: text,
    published_at: '2026-12-09T10:00:00+08:00',
    analysis: category ? { id: id * 10, signal_score: 4, category } : null,
  }
}

describe('今日快讯列表', () => {
  it('全量渲染当日条目，不再显示截断提示', () => {
    const items = Array.from({ length: 201 }, (_, i) => makeItem(i + 1))
    render(<NewsList todayItems={items} pastDates={[]} />)

    expect(screen.getAllByRole('listitem')).toHaveLength(201)
    expect(screen.queryByText(/列表只加载最新/)).toBeNull()
    expect(screen.getByText('201 条')).toBeTruthy()
  })

  it('分类 tag 只筛出对应分类，再次点击恢复全部', () => {
    const items = [
      makeItem(1, 'policy', '政策快讯'),
      makeItem(2, 'company', '公司快讯甲'),
      makeItem(3, 'company', '公司快讯乙'),
      makeItem(4, undefined, '未分析快讯'),
    ]
    render(<NewsList todayItems={items} pastDates={[]} />)

    const chip = () => screen.getByRole('button', { name: /公司/ })

    fireEvent.click(chip())
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByText('公司快讯甲')).toBeTruthy()
    expect(screen.queryByText('政策快讯')).toBeNull()
    expect(screen.queryByText('未分析快讯')).toBeNull()
    expect(screen.getByText('2 条')).toBeTruthy()

    fireEvent.click(chip())
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
  })

  it('未分析的条目只在「全部」下展示', () => {
    const items = [makeItem(1, 'policy'), makeItem(2, undefined)]
    render(<NewsList todayItems={items} pastDates={[]} />)

    fireEvent.click(screen.getByRole('button', { name: /政策/ }))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /全部/ }))
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })
})
