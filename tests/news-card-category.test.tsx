import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import NewsCard from '@/components/NewsCard'

function makeItem(category: string) {
  return {
    id: 1,
    rich_text: '测试快讯',
    published_at: '2026-12-09T10:00:00+08:00',
    analysis: { id: 10, signal_score: 4, category },
  }
}

describe('今日新闻卡片的分类文案', () => {
  it.each([
    ['policy', '政策'],
    ['geopolitics', '地缘'],
    ['industry', '行业'],
    ['company', '公司'],
    ['macro', '宏观'],
    ['market_rumor', '传闻'],
  ])('%s 显示为中文「%s」', (category, label) => {
    render(<NewsCard item={makeItem(category)} index={0} />)

    expect(screen.getByText(label)).toBeTruthy()
    expect(screen.queryByText(category)).toBeNull()
  })

  it('未知分类原样显示', () => {
    render(<NewsCard item={makeItem('unknown_cat')} index={0} />)

    expect(screen.getByText('unknown_cat')).toBeTruthy()
  })
})
