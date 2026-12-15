import {
  Activity,
  Bot,
  CalendarDays,
  FileText,
  ListChecks,
  Newspaper,
  NotebookPen,
  Radar,
  Star,
  type LucideIcon,
} from 'lucide-react'

export interface NavItem {
  href: string
  label: string
  icon: LucideIcon
  match: (pathname: string) => boolean
}

// 五个一级入口统一四字命名：今日概览吸收收盘简报、新闻线索、信号分析与投研台四个视图。
export const TODAY_ITEMS: NavItem[] = [
  {
    href: '/today',
    label: '今日概览',
    icon: CalendarDays,
    match: (p) =>
      p === '/today' ||
      p === '/' ||
      p === '/desk' ||
      p === '/analysis' ||
      p.startsWith('/signal/') ||
      p.startsWith('/thread/') ||
      p.startsWith('/analytics/'),
  },
  {
    href: '/paper',
    label: '投资顾问',
    icon: Bot,
    match: (p) => p === '/paper' || p.startsWith('/paper/'),
  },
  {
    href: '/watchlist',
    label: '自选持仓',
    icon: Star,
    match: (p) => p === '/watchlist' || p === '/portfolio' || p.startsWith('/stock/'),
  },
]

export const RESEARCH_ITEMS: NavItem[] = [
  {
    href: '/agent',
    label: '研究助手',
    icon: NotebookPen,
    // 问答（/agent）与论点日记（/research）同页两 tab。
    match: (p) => p === '/agent' || p.startsWith('/agent/') || p === '/research',
  },
]

export const SYSTEM_ITEMS: NavItem[] = [
  { href: '/tasks', label: '任务中心', icon: ListChecks, match: (p) => p === '/tasks' },
]

export const SIDEBAR_GROUPS = [
  { label: '日常', items: TODAY_ITEMS },
  { label: '研究', items: RESEARCH_ITEMS },
  { label: '系统', items: SYSTEM_ITEMS },
]

// 今日的四个视图；顺序即页内切换顺序。
export const TODAY_VIEWS = [
  { href: '/today', label: '收盘简报', icon: FileText, key: 'brief' },
  { href: '/', label: '新闻线索', icon: Newspaper, key: 'news' },
  { href: '/analysis', label: '信号分析', icon: Activity, key: 'analysis' },
  { href: '/desk', label: '投研台', icon: Radar, key: 'desk' },
] as const

// 手机底栏固定五个入口。显式列出 href：新增侧栏项不会悄悄挤进 grid-cols-5。
const MOBILE_HREFS = ['/today', '/paper', '/watchlist', '/agent', '/tasks']
const ALL_NAV_ITEMS = SIDEBAR_GROUPS.flatMap((group) => group.items)

export const MOBILE_ITEMS: NavItem[] = MOBILE_HREFS
  .map((href) => ALL_NAV_ITEMS.find((item) => item.href === href))
  .filter((item): item is NavItem => Boolean(item))
