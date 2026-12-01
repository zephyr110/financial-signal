import { describe, expect, it } from 'vitest'
import { parseSidebarOpen } from '@/lib/sidebar-preference'

describe('parseSidebarOpen', () => {
  it('未设置时默认展开', () => {
    expect(parseSidebarOpen(undefined)).toBe(true)
    expect(parseSidebarOpen(null)).toBe(true)
    expect(parseSidebarOpen('')).toBe(true)
    expect(parseSidebarOpen('theme=dark')).toBe(true)
  })

  it('能从中段的 Cookie 里读出折叠与展开', () => {
    expect(parseSidebarOpen('sidebar_state=false')).toBe(false)
    expect(parseSidebarOpen('theme=dark; sidebar_state=false; token=x')).toBe(false)
    expect(parseSidebarOpen('sidebar_state=true')).toBe(true)
  })

  it('不会误匹配名称相近的其他 Cookie', () => {
    expect(parseSidebarOpen('my_sidebar_state=false')).toBe(true)
    expect(parseSidebarOpen('sidebar_state_extra=false')).toBe(true)
  })

  it('值不是 true/false 时按默认展开处理', () => {
    expect(parseSidebarOpen('sidebar_state=0')).toBe(true)
    expect(parseSidebarOpen('sidebar_state=')).toBe(true)
  })
})
