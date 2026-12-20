import { useId, useState } from 'react'
import { Pause, Play, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { formatCny } from '@/lib/cockpit/format'
import { centsToYuanInput, paperCashError, yuanToCents } from '@/lib/paper/cash'
import { PAPER_CONSENT_VERSION } from '@/lib/paper/consent'
import { PAPER_RISK_TIERS, type PaperRiskTier } from '@/lib/paper/risk-tier'
import { cn } from '@/lib/utils'

const RISK_TIER_LABEL: Record<PaperRiskTier, string> = {
  standard: '标准',
  conservative: '保守',
}

async function postAction(url: string, body: Record<string, unknown> = {}): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await res.json().catch(() => null) as { error?: { message?: string } } | null
  if (!res.ok) throw new Error(json?.error?.message || '操作失败，请稍后重试。')
}

/** 实验生命周期按钮：暂停需原因，重置先二次确认并可改本金，恢复沿用原计时。compact 供状态条使用，仅保留暂停/恢复。 */
export function PaperActions({
  experimentId,
  status,
  initialCashCents,
  policyVersion,
  riskTier,
  latestPolicyVersion,
  onChanged,
  compact = false,
}: {
  experimentId: string
  status: string
  initialCashCents: number
  policyVersion: string
  riskTier: PaperRiskTier
  latestPolicyVersion: string
  onChanged: () => Promise<void> | void
  compact?: boolean
}) {
  const pauseReasonId = useId()
  const [mode, setMode] = useState<'idle' | 'pause' | 'reset'>('idle')
  const [reason, setReason] = useState('')
  const [resetCashInput, setResetCashInput] = useState('')
  const [resetTier, setResetTier] = useState<PaperRiskTier>(riskTier)
  const [adoptLatest, setAdoptLatest] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const resetCash = yuanToCents(resetCashInput)
  const resetCashError = paperCashError(resetCash)
  const canAdoptLatest = latestPolicyVersion !== policyVersion

  async function run(action: 'start' | 'pause' | 'reset') {
    setBusy(true)
    setError(null)
    try {
      const url = action === 'start'
        ? '/api/paper/auto-trading/resume'
        : action === 'pause'
          ? '/api/paper/auto-trading/pause'
          : `/api/paper/experiments/${encodeURIComponent(experimentId)}/reset`
      await postAction(url,
        action === 'pause'
          ? { reason: reason.trim() }
          : action === 'reset'
            ? {
                initialCashCents: resetCash ?? initialCashCents,
                riskTier: resetTier,
                consentVersion: PAPER_CONSENT_VERSION,
                ...(adoptLatest && canAdoptLatest ? { adoptLatestPolicy: true } : {}),
              }
            : { consentVersion: PAPER_CONSENT_VERSION })
      setMode('idle')
      setReason('')
      setAdoptLatest(false)
      await onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-2">
        {(status === 'paused' || status === 'planned') && (
          <Button size="sm" disabled={busy} onClick={() => void run('start')}>
            <Play aria-hidden="true" />
            {compact ? (status === 'planned' ? '开始' : '恢复') : status === 'planned' ? '开始实验' : '恢复实验'}
          </Button>
        )}
        {status === 'active' && mode !== 'pause' && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setMode('pause')}>
            <Pause aria-hidden="true" />
            {compact ? '暂停' : '暂停实验'}
          </Button>
        )}
        {!compact && (status === 'active' || status === 'paused') && mode !== 'reset' && (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setResetCashInput(centsToYuanInput(initialCashCents))
              setResetTier(riskTier)
              setMode('reset')
            }}
          >
            <RotateCcw aria-hidden="true" />
            重置
          </Button>
        )}
      </div>

      {mode === 'pause' && (
        <div className="w-full max-w-sm rounded-control border bg-card p-3 text-left">
          <label className="ck-label" htmlFor={pauseReasonId}>暂停原因</label>
          <Textarea
            id={pauseReasonId}
            className="mt-1 min-h-16 text-sm"
            value={reason}
            maxLength={300}
            placeholder="例如：数据源连续缺失，先修复再继续"
            onChange={(event) => setReason(event.target.value)}
          />
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setMode('idle')}>取消</Button>
            <Button size="sm" disabled={busy || !reason.trim()} onClick={() => void run('pause')}>
              {busy ? '暂停中…' : '确认暂停'}
            </Button>
          </div>
        </div>
      )}

      {mode === 'reset' && (
        <div className="w-full max-w-sm rounded-control border border-destructive/35 bg-destructive/5 p-3 text-left">
          <p className="text-body-sm font-semibold">重置会关闭当前实验</p>
          <p className="mt-1 text-caption leading-5 text-muted-foreground">
            旧账户与账本保留只读，新实验从今天重新计时并重新授权；初始资金与风险档位可调整。仍有未结束委托时会被拒绝。
          </p>
          {canAdoptLatest && (
            <label className="mt-2 flex items-start gap-2 text-caption leading-5">
              <input
                type="checkbox"
                className="mt-0.5 size-3.5 flex-none accent-primary"
                checked={adoptLatest}
                onChange={(event) => setAdoptLatest(event.target.checked)}
              />
              <span>
                采用最新核心-卫星策略（{latestPolicyVersion}）：新实验的卫星仓与单票上限更严，能放下的仓位更小；不勾选则沿用 {policyVersion}。
              </span>
            </label>
          )}
          <div className="mt-2">
            <span className="ck-label">新的风险档位</span>
            <div className="mt-1 grid grid-cols-2 gap-2">
              {PAPER_RISK_TIERS.map((tier) => {
                const selected = resetTier === tier
                return (
                  <button
                    key={tier}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setResetTier(tier)}
                    className={cn(
                      'rounded-control border px-3 py-2 text-left text-caption font-medium transition-colors',
                      selected
                        ? 'border-primary bg-primary/5'
                        : 'border-border bg-card hover:border-foreground/25',
                    )}
                  >
                    {RISK_TIER_LABEL[tier]}
                    <span className="ml-1 font-normal text-muted-foreground">
                      {tier === riskTier ? '（当前）' : tier === 'conservative' ? '更严' : '标准'}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
          <div className="mt-2">
            <label className="ck-label" htmlFor="paper-reset-cash">新的初始资金（元）</label>
            <Input
              id="paper-reset-cash"
              className="mt-1 text-base md:text-sm tabular-nums"
              inputMode="decimal"
              autoComplete="off"
              maxLength={20}
              value={resetCashInput}
              aria-invalid={Boolean(resetCashError)}
              aria-describedby="paper-reset-cash-hint"
              onChange={(event) => setResetCashInput(event.target.value)}
            />
            <p
              id="paper-reset-cash-hint"
              className={cn(
                'mt-1 text-caption leading-5',
                resetCashError ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {resetCashError ?? `当前 ${formatCny(initialCashCents)}；范围 ¥10,000–¥10,000,000`}
            </p>
          </div>
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setMode('idle')}>取消</Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={busy || resetCash === null || resetCashError !== null}
              onClick={() => void run('reset')}
            >
              {busy ? '重置中…' : '确认重置并开新实验'}
            </Button>
          </div>
        </div>
      )}

      {error && <p className="ck-form-error" role="alert">{error}</p>}
    </div>
  )
}
