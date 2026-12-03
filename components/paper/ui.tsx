import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { riskBlocking } from '@/lib/paper/display'

export type Tone = 'neutral' | 'accent' | 'ok' | 'warning' | 'critical'

const TAG_TONE: Record<Tone, string> = {
  neutral: 'border-border bg-muted/60 text-muted-foreground',
  accent: 'border-primary/25 bg-primary/10 text-primary',
  ok: 'border-positive/30 bg-positive/10 text-positive',
  warning: 'border-chart-5/35 bg-chart-5/10 text-chart-5',
  critical: 'border-destructive/35 bg-destructive/10 text-destructive',
}

/** 模拟盘两页共用，避免状态胶囊的样式与色调口径漂移。 */
export function Tag({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={cn(
      'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4',
      TAG_TONE[tone],
    )}>
      {children}
    </span>
  )
}

export function statusTone(status: string): Tone {
  if (status === 'active' || status === 'pass' || status === 'filled' || status === 'executed') return 'ok'
  if (status === 'paused' || status === 'warn' || status === 'settlement_pending'
    || status === 'confirmed' || status === 'triggered' || status === 'missing_price') return 'warning'
  if (status === 'fail' || status === 'rejected' || status === 'invalidated' || status === 'closed') return 'critical'
  return 'neutral'
}

export interface RiskLike {
  killSwitch: boolean
  dataQuality: string
}

/** 风控状态要看停牌与数据质量两者；只看 killSwitch 会漏掉缺价结算。 */
export function riskLabel(risk: RiskLike): string {
  if (risk.killSwitch) return '已停牌'
  if (risk.dataQuality === 'fail') return '数据失败'
  if (risk.dataQuality === 'warn') return '数据警告'
  return '正常'
}

export function riskTone(risk: RiskLike): Tone {
  if (riskBlocking(risk)) return 'critical'
  if (risk.dataQuality === 'warn') return 'warning'
  return 'ok'
}

const RUN_STATUS_TONE: Record<string, Tone> = {
  planning: 'warning',
  planned: 'neutral',
  partial: 'warning',
  executed: 'ok',
  failed: 'critical',
  skipped: 'neutral',
}

export function runStatusTone(status: string): Tone {
  return RUN_STATUS_TONE[status] ?? 'neutral'
}
