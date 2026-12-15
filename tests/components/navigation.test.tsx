import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MOBILE_ITEMS, SIDEBAR_GROUPS } from '@/lib/nav'
import { MobileBottomNav } from '@/components/mobile-bottom-nav'
import { TodayTabs } from '@/components/TodayTabs'

const routerState = vi.hoisted(() => ({ pathname: '/' }))

vi.mock('next/router', () => ({
  useRouter: () => ({
    pathname: routerState.pathname,
    asPath: routerState.pathname,
    query: {},
    isReady: true,
    replace: vi.fn(),
    push: vi.fn(),
  }),
}))

beforeEach(() => {
  routerState.pathname = '/'
  cleanup()
})

describe('侧栏信息架构', () => {
  it('日常、研究、系统三组收敛为五个一级入口', () => {
    expect(SIDEBAR_GROUPS.map((group) => group.label)).toEqual(['日常', '研究', '系统'])
    expect(SIDEBAR_GROUPS[0].items.map((item) => item.label)).toEqual(['今日概览', '投资顾问', '自选持仓'])
    expect(SIDEBAR_GROUPS[1].items.map((item) => item.label)).toEqual(['研究助手'])
    expect(SIDEBAR_GROUPS[2].items.map((item) => item.label)).toEqual(['任务中心'])
  })

  it('今日入口覆盖收盘简报、新闻线索、信号分析与投研台四个视图', () => {
    const today = SIDEBAR_GROUPS[0].items[0]
    expect(today.href).toBe('/today')
    expect(today.match('/today')).toBe(true)
    expect(today.match('/')).toBe(true)
    expect(today.match('/desk')).toBe(true)
    expect(today.match('/analysis')).toBe(true)
    expect(today.match('/signal/123')).toBe(true)
    expect(today.match('/thread/9')).toBe(true)
    expect(today.match('/analytics/value')).toBe(true)
    expect(today.match('/watchlist')).toBe(false)
  })

  it('自选持仓、研究分别覆盖合并后的子路由', () => {
    const holdings = SIDEBAR_GROUPS[0].items[2]
    expect(holdings.href).toBe('/watchlist')
    expect(holdings.match('/watchlist')).toBe(true)
    expect(holdings.match('/portfolio')).toBe(true)
    expect(holdings.match('/stock/600519')).toBe(true)

    const research = SIDEBAR_GROUPS[1].items[0]
    expect(research.href).toBe('/agent')
    expect(research.match('/agent')).toBe(true)
    expect(research.match('/research')).toBe(true)
    expect(research.match('/analysis')).toBe(false)
  })

  it('投资顾问入口覆盖总览与复盘页', () => {
    const paper = SIDEBAR_GROUPS[0].items[1]
    expect(paper.href).toBe('/paper')
    expect(paper.match('/paper')).toBe(true)
    expect(paper.match('/paper/agent')).toBe(true)
  })

  it('手机底栏固定五个一级入口', () => {
    expect(MOBILE_ITEMS.map((item) => item.href)).toEqual([
      '/today',
      '/paper',
      '/watchlist',
      '/agent',
      '/tasks',
    ])
  })
})

describe('手机底栏', () => {
  it('根路径只把“今日”标为当前分区，不冒充当前页', () => {
    routerState.pathname = '/'
    render(<MobileBottomNav />)
    expect(screen.getAllByRole('link')).toHaveLength(5)
    expect(screen.getByRole('link', { name: /今日/ }).getAttribute('aria-current')).toBe('true')
  })

  it('收盘简报路径才把“今日”标为当前页', () => {
    routerState.pathname = '/today'
    render(<MobileBottomNav />)
    expect(screen.getByRole('link', { name: /今日/ }).getAttribute('aria-current')).toBe('page')
  })

  it('新闻线索、信号分析与投研台视图不额外占底栏位', () => {
    routerState.pathname = '/'
    render(<MobileBottomNav />)
    expect(screen.queryByRole('link', { name: /新闻线索/ })).toBeNull()
    cleanup()
    routerState.pathname = '/analysis'
    render(<MobileBottomNav />)
    expect(screen.queryByRole('link', { name: /信号分析/ })).toBeNull()
    cleanup()
    routerState.pathname = '/desk'
    render(<MobileBottomNav />)
    expect(screen.queryByRole('link', { name: /投研台/ })).toBeNull()
  })
})

describe('今日视图切换', () => {
  it('收盘简报为当前视图时只标记对应入口', () => {
    routerState.pathname = '/today'
    render(<TodayTabs />)
    expect(screen.getByRole('link', { name: /收盘简报/ }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: /新闻线索/ }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('link', { name: /信号分析/ }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('link', { name: /投研台/ }).getAttribute('aria-current')).toBeNull()
  })

  it('信号分析为当前视图时指向 /analysis', () => {
    routerState.pathname = '/analysis'
    render(<TodayTabs />)
    const analysis = screen.getByRole('link', { name: /信号分析/ })
    expect(analysis.getAttribute('aria-current')).toBe('page')
    expect(analysis.getAttribute('href')).toBe('/analysis')
  })

  it('视图切换为全圆角胶囊，内外层圆角一致', () => {
    routerState.pathname = '/analysis'
    render(<TodayTabs />)
    const nav = screen.getByRole('navigation', { name: '今日视图' })
    expect(nav.className).toContain('rounded-full')
    for (const link of screen.getAllByRole('link')) {
      expect(link.className).toContain('rounded-full')
    }
  })

  it('新闻线索为当前视图时指回根路径', () => {
    routerState.pathname = '/'
    render(<TodayTabs />)
    const news = screen.getByRole('link', { name: /新闻线索/ })
    expect(news.getAttribute('aria-current')).toBe('page')
    expect(news.getAttribute('href')).toBe('/')
  })

  it('投研台为当前视图时指向 /desk', () => {
    routerState.pathname = '/desk'
    render(<TodayTabs />)
    const desk = screen.getByRole('link', { name: /投研台/ })
    expect(desk.getAttribute('aria-current')).toBe('page')
    expect(desk.getAttribute('href')).toBe('/desk')
  })
})
