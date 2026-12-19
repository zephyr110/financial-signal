import Link from 'next/link'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface ViewTab {
  href: string
  label: string
  current: boolean
  icon?: LucideIcon
}

/**
 * 合并页的视图切换：每个 tab 是独立路由，今日概览、研究助手、自选持仓共用这一套胶囊样式。
 * 统一放在页面内容区页头左上（视图切换在上，一行说明文案在下，不进全局顶栏）；窄屏隐藏图标，避免四视图挤爆一行。
 */
export function ViewTabs({ label, tabs }: { label: string; tabs: ViewTab[] }) {
  return (
    <nav
      aria-label={label}
      className="inline-flex w-fit shrink-0 items-center gap-0.5 rounded-full border bg-muted/40 p-0.5"
    >
      {tabs.map((tab) => {
        const Icon = tab.icon
        return (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={tab.current ? 'page' : undefined}
            className={cn(
              'inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-body-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-3',
              tab.current
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {Icon && <Icon className="hidden size-3.5 shrink-0 sm:block" aria-hidden="true" />}
            {tab.label}
          </Link>
        )
      })}
    </nav>
  )
}
