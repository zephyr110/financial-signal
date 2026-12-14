import { useRouter } from 'next/router'
import { TODAY_VIEWS } from '@/lib/nav'
import { ViewTabs } from '@/components/cockpit/view-tabs'

/** 今日模块的四个视图共用同一入口，用路由切换，不再拆成多套产品。 */
export function TodayTabs() {
  const { pathname } = useRouter()
  const active = TODAY_VIEWS.find((view) => view.href === pathname)?.key ?? 'brief'
  return (
    <ViewTabs
      label="今日视图"
      tabs={TODAY_VIEWS.map((view) => ({
        href: view.href,
        label: view.label,
        icon: view.icon,
        current: view.key === active,
      }))}
    />
  )
}
