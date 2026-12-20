import type { ReactNode } from 'react'
import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import type { SourceHealth } from '@/lib/cockpit/types'
import { formatTimeWithDate, sourceHealthAlert } from '@/lib/cockpit/format'
import AppShell from '@/components/app-shell'
import { CONTENT_GUTTER } from '@/lib/layout-classes'
import { DemoBanner } from './bits'

/**
 * 财经信号页面容器：共用 AppShell / 侧栏 / 顶栏 / 移动底栏，
 * 这里只保留驾驶舱的页头、页脚与数据源异常告警。
 */
export function CockpitShell({
  title,
  eyebrow,
  subtitle,
  asOf,
  isDemo,
  actions,
  headerAction,
  tabs,
  sourceHealth = [],
  children,
}: {
  title: string
  eyebrow?: string
  subtitle?: ReactNode
  asOf?: string
  isDemo?: boolean
  actions?: ReactNode
  headerAction?: ReactNode
  /** 页内视图切换（TodayTabs / ViewTabs）：置顶于左侧页头，一行说明文案紧随其下。 */
  tabs?: ReactNode
  /** 只用来决定是否在页脚给出异常告警；完整状态在任务中心。 */
  sourceHealth?: SourceHealth[]
  children: ReactNode
}) {
  const sourceAlert = sourceHealthAlert(sourceHealth)

  return (
    <AppShell title={title} actions={actions}>
      {/* 内容区与投研台同宽：占满侧栏右侧，水平留白一致 */}
      <div className={`w-full pb-page-bottom ${CONTENT_GUTTER}`}>
        <div className="min-w-0" id="ck-main">
          <header className="flex flex-wrap items-start justify-between gap-3 pb-5 pt-page-top">
            <div className="min-w-0">
              <h1 className="sr-only">{title}</h1>
              {tabs && <div>{tabs}</div>}
              {(eyebrow || asOf) && (
                <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground${tabs ? ' mt-2' : ''}`}>
                  {eyebrow && <span>{eyebrow}</span>}
                  {eyebrow && asOf && <span aria-hidden="true">·</span>}
                  {asOf && <span>更新 {formatTimeWithDate(asOf)}</span>}
                </div>
              )}
              {subtitle && (
                <p className={`max-w-2xl text-body-sm leading-5 text-muted-foreground ${tabs ? 'mt-2' : eyebrow || asOf ? 'mt-1' : ''}`}>{subtitle}</p>
              )}
            </div>
            {headerAction && <div className="shrink-0">{headerAction}</div>}
          </header>

          <div className="ck-root">
            {isDemo && <DemoBanner />}
            {children}
            {/* 不加 padding：无告警时 mt-8 与免责行 mt-3 折叠成 32px，与页底 pb-page-bottom（32）对称 */}
            <footer className="mt-8">
              {sourceAlert && (
                <div className={`ck-source-alert is-${sourceAlert.tone}`}>
                  <span className={`ck-status-dot ck-status-${sourceAlert.tone}`} aria-hidden="true" />
                  <span className="ck-source-alert-text">{sourceAlert.text}</span>
                  <Link className="ck-source-alert-link" href="/tasks#source-health">
                    查看数据源状态
                    <ArrowRight aria-hidden="true" />
                  </Link>
                </div>
              )}
              <div className="mt-3 flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                <span>财经信号 · 个人研究记录，不构成投资建议。</span>
                <span>数据先于判断。</span>
              </div>
            </footer>
          </div>
        </div>
      </div>
    </AppShell>
  )
}
