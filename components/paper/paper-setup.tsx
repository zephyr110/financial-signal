import { useState, type FormEvent } from 'react'
import Link from 'next/link'
import { ArrowLeft, ArrowRight, CalendarCheck, Check, LockKeyhole, Scale, ShieldCheck } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatCny } from '@/lib/cockpit/format'
import {
  DEFAULT_PAPER_CASH_CENTS,
  centsToYuanInput,
  paperCashError,
  yuanToCents,
} from '@/lib/paper/cash'
import { PAPER_CONSENT_VERSION } from '@/lib/paper/consent'
import type { PaperRiskTier } from '@/lib/paper/risk-tier'
import { cn } from '@/lib/utils'

/**
 * 首次使用四步引导：本金 → 授权与风控 → 风险档位 → 确认启动。
 * 说明步骤可跳过；设置里的「重看投资顾问引导」以 review 模式复用同一套内容。
 */

const CASH_TIERS = [
  { cents: 10_000_000, label: '¥10 万', note: '先跑通流程' },
  { cents: 20_000_000, label: '¥20 万', note: '规格默认' },
  { cents: 50_000_000, label: '¥50 万', note: '更接近实盘仓位' },
] as const

const STEPS = [
  { id: 1, label: '本金' },
  { id: 2, label: '授权与风控' },
  { id: 3, label: '风险档位' },
  { id: 4, label: '确认启动' },
] as const

const TERMS = [
  {
    icon: LockKeyhole,
    title: '开始即授权',
    text: '规则、费用与基准写进实验，投资顾问获得全权委托，按计划自动买卖；你不需要逐笔确认。暂停会吊销授权，恢复需重新确认。',
  },
  {
    icon: ShieldCheck,
    title: '风控先于收益',
    text: '单票、单行业、卫星仓比例与单笔亏损都有上限；触发日亏损或最大回撤即停手。标准与保守两档在创建或重置实验时选定，保守档整体收紧各项上限。',
  },
  {
    icon: CalendarCheck,
    title: '按交易日运行',
    text: '17:35 收盘后生成次日计划，08:30 盘前复核并自动转委托，09:15 截止，16:20 按官方开盘价结算；盘中 10:00 / 11:00 / 13:30 / 14:30 按最新快照价自动交易；休市与调休日不处理行情。',
  },
  {
    icon: Scale,
    title: '认账不认故事',
    text: '每个判断留下证据、反证与证伪条件，事后按 T+1/5/20 对账；样本不足时只报计数，不下有效性结论。',
  },
]

const RISK_TIERS: Array<{
  id: PaperRiskTier
  label: string
  tagline: string
  points: string[]
}> = [
  {
    id: 'standard',
    label: '标准',
    tagline: '默认档位，适合先验证自主交易流程',
    points: [
      '卫星仓 ≤ 30% 净值，其余留现金',
      '单票 ≤ 20%（卫星内 ≤ 6%），单行业 ≤ 40%（卫星内 ≤ 12%）',
      '最多持有 5 只，单日最多 3 笔委托',
      '单笔亏损 ≤ 2%，日亏损 ≤ 2%，最大回撤 ≤ 10%',
      '买入最低置信度 50',
    ],
  },
  {
    id: 'conservative',
    label: '保守',
    tagline: '仓位与止损都更紧，牺牲弹性换稳定',
    points: [
      '卫星仓 ≤ 20% 净值，现金缓冲更高',
      '单票 ≤ 10%（卫星内 ≤ 4%），单行业 ≤ 20%（卫星内 ≤ 8%）',
      '最多持有 3 只，单日最多 2 笔委托',
      '单笔亏损 ≤ 1%，日亏损 ≤ 1%，最大回撤 ≤ 6%',
      '买入最低置信度 60',
    ],
  },
]

export interface PaperSetupInitial {
  name: string
  initialCashCents: number
  riskTier: PaperRiskTier
}

export function PaperSetup({
  onChanged,
  review = false,
  initial,
}: {
  onChanged: () => Promise<void> | void
  /** 只读重看：回显当前实验，隐藏提交与授权勾选，最后一步返回模拟盘。 */
  review?: boolean
  /** 重看时展示当前实验的设置，而不是写死的默认值。 */
  initial?: PaperSetupInitial
}) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1)
  const [name, setName] = useState(initial?.name ?? '虚拟投资顾问')
  const [cashInput, setCashInput] = useState(centsToYuanInput(initial?.initialCashCents ?? DEFAULT_PAPER_CASH_CENTS))
  const [riskTier, setRiskTier] = useState<PaperRiskTier>(initial?.riskTier ?? 'standard')
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cash = yuanToCents(cashInput)
  const cashError = paperCashError(cash)
  const cashReady = cash !== null && cashError === null
  const selectedTier = RISK_TIERS.find((tier) => tier.id === riskTier) ?? RISK_TIERS[0]

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (review) return
    setError(null)
    if (cash === null || cashError !== null) {
      setError(cashError ?? '请输入有效的初始资金')
      setStep(1)
      return
    }
    const initialCashCents = cash
    setBusy(true)
    try {
      const res = await fetch('/api/paper/experiments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          initialCashCents,
          riskTier,
          consentVersion: PAPER_CONSENT_VERSION,
        }),
      })
      const json = await res.json().catch(() => null) as { error?: { message?: string } } | null
      if (!res.ok) {
        setError(json?.error?.message || '实验创建失败。')
        return
      }
      await onChanged()
    } catch {
      setError('网络连接失败，实验未创建。')
    } finally {
      setBusy(false)
    }
  }

  const next = () => setStep((current) => (current < 4 ? (current + 1) as 1 | 2 | 3 | 4 : current))
  const back = () => setStep((current) => (current > 1 ? (current - 1) as 1 | 2 | 3 | 4 : current))

  return (
    <div className="mx-auto w-full max-w-2xl">
      <section className="ck-card ck-card-pad" aria-labelledby="paper-setup-title">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-medium tracking-wide text-muted-foreground">
              {review ? '投资顾问引导 · 重看' : '首次使用'}
            </p>
            <h2 className="mt-1 text-display-sm font-semibold tracking-tight" id="paper-setup-title">
              {review ? '四步了解投资顾问' : '四步启动投资顾问'}
            </h2>
          </div>
          {review && (
            <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href="/paper">
              返回投资顾问
            </Link>
          )}
        </div>
        <p className="mt-2 text-body-sm leading-6 text-muted-foreground">
          这不是回测，也不是荐股：设定虚拟本金并授权后，投资顾问自主决策、自动买卖，再用真实行情逐日对账。
        </p>

        <ol className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1" aria-label="引导进度">
          {STEPS.map((item, index) => {
            const current = step === item.id
            const done = step > item.id
            return (
              <li className="flex items-center gap-2" key={item.id}>
                <button
                  type="button"
                  aria-current={current ? 'step' : undefined}
                  disabled={review ? false : item.id > step}
                  onClick={() => setStep(item.id)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-micro font-medium transition-colors',
                    current
                      ? 'border-primary bg-primary/5 text-foreground'
                      : done
                        ? 'border-border text-foreground'
                        : 'border-border text-muted-foreground',
                    !review && item.id > step ? 'cursor-not-allowed opacity-60' : 'hover:border-foreground/25',
                  )}
                >
                  {done ? <Check className="size-3" aria-hidden="true" /> : <span className="tabular-nums">{item.id}</span>}
                  {item.label}
                </button>
                {index < STEPS.length - 1 && <span className="text-muted-foreground/60" aria-hidden="true">—</span>}
              </li>
            )
          })}
        </ol>

        <form className="mt-5" onSubmit={(event) => void submit(event)} noValidate>
          {step === 1 && (
            <div className="grid gap-4">
              <div>
                <label className="ck-label" htmlFor="paper-name">投资顾问名称</label>
                <Input
                  id="paper-name"
                  className="text-base md:text-sm"
                  value={name}
                  maxLength={80}
                  required
                  readOnly={review}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>

              <fieldset>
                <legend className="ck-label">虚拟初始资金（元）</legend>
                <div className="mt-1 grid gap-2 sm:grid-cols-3">
                  {CASH_TIERS.map((tier) => {
                    const selected = cash === tier.cents
                    return (
                      <button
                        key={tier.cents}
                        type="button"
                        aria-pressed={selected}
                        disabled={review}
                        onClick={() => setCashInput(centsToYuanInput(tier.cents))}
                        className={cn(
                          'rounded-control border px-3 py-3 text-left transition-colors',
                          selected
                            ? 'border-primary bg-primary/5'
                            : 'border-border bg-card hover:border-foreground/25',
                        )}
                      >
                        <span className="flex items-center justify-between gap-2">
                          <b className="text-sm font-semibold">{tier.label}</b>
                          {selected && <Check className="size-4 text-primary" aria-hidden="true" />}
                        </span>
                        <span className="mt-0.5 block text-caption text-muted-foreground">{tier.note}</span>
                      </button>
                    )
                  })}
                </div>
                <div className="mt-3">
                  <label className="ck-label" htmlFor="paper-cash">自定义金额（元）</label>
                  <Input
                    id="paper-cash"
                    className="mt-1 text-base md:text-sm tabular-nums"
                    inputMode="decimal"
                    autoComplete="off"
                    maxLength={20}
                    value={cashInput}
                    aria-invalid={Boolean(cashError)}
                    aria-describedby="paper-cash-hint"
                    readOnly={review}
                    onChange={(event) => setCashInput(event.target.value)}
                  />
                  <p
                    id="paper-cash-hint"
                    className={cn(
                      'mt-1 text-caption leading-5',
                      cashError ? 'text-destructive' : 'text-muted-foreground',
                    )}
                  >
                    {cashError ?? '范围 ¥10,000–¥10,000,000，最多两位小数；也可直接点上方档位。'}
                  </p>
                </div>
              </fieldset>

              <p className="text-caption leading-5 text-muted-foreground">
                基准固定为上证指数（000001.SH，价格指数，不含股息）。
              </p>
            </div>
          )}

          {step === 2 && (
            <div className="grid gap-3">
              <div className="grid gap-3 sm:grid-cols-2">
                {TERMS.map((term) => (
                  <div className="rounded-control border p-3" key={term.title}>
                    <div className="flex items-start gap-2.5">
                      <span className="flex size-7 flex-none items-center justify-center rounded-item bg-muted text-muted-foreground">
                        <term.icon className="size-3.5" aria-hidden="true" />
                      </span>
                      <div>
                        <h3 className="text-body font-semibold">{term.title}</h3>
                        <p className="mt-1 text-caption leading-5 text-muted-foreground">{term.text}</p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              <p className="text-caption leading-5 text-muted-foreground">
                授权只覆盖虚拟资金与页面记录，不接券商、不发真实委托；所有操作可在顶部状态条暂停。
              </p>
            </div>
          )}

          {step === 3 && (
            <fieldset className="grid gap-3">
              <legend className="ck-label">风险档位</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {RISK_TIERS.map((tier) => {
                  const selected = riskTier === tier.id
                  return (
                    <button
                      key={tier.id}
                      type="button"
                      aria-pressed={selected}
                      disabled={review}
                      onClick={() => setRiskTier(tier.id)}
                      className={cn(
                        'rounded-control border p-3 text-left transition-colors',
                        selected
                          ? 'border-primary bg-primary/5'
                          : 'border-border bg-card hover:border-foreground/25',
                      )}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <b className="text-sm font-semibold">{tier.label}</b>
                        {selected && <Check className="size-4 text-primary" aria-hidden="true" />}
                      </span>
                      <span className="mt-0.5 block text-caption text-muted-foreground">{tier.tagline}</span>
                      <ul className="mt-2 grid gap-1 pl-4 text-caption leading-5 text-muted-foreground">
                        {tier.points.map((point) => (
                          <li className="list-disc" key={point}>{point}</li>
                        ))}
                      </ul>
                    </button>
                  )
                })}
              </div>
              <p className="text-caption leading-5 text-muted-foreground">
                档位写进实验后不能放宽；如需更换，只能重置实验并显式选择新档位。
              </p>
            </fieldset>
          )}

          {step === 4 && (
            <div className="grid gap-3">
              <dl className="grid gap-2 rounded-control border bg-muted/30 p-3 text-caption leading-5">
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">投资顾问</dt>
                  <dd className="font-medium">{name.trim() || '虚拟投资顾问'}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">虚拟本金</dt>
                  <dd className="tabular-nums font-medium">{cash !== null ? formatCny(cash) : '—'}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">风险档位</dt>
                  <dd className="font-medium">{selectedTier.label}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">基准</dt>
                  <dd className="text-right">上证指数 000001.SH<br /><span className="text-muted-foreground">价格指数 · 不含股息</span></dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted-foreground">节奏</dt>
                  <dd className="text-right">17:35 生成次日计划<br /><span className="text-muted-foreground">08:30 盘前复核 · 09:15 截止 · 16:20 结算 · 盘中 10:00 / 11:00 / 13:30 / 14:30 自动交易</span></dd>
                </div>
              </dl>

              {!review && (
                <label className="flex items-start gap-2 text-caption leading-5">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-3.5 flex-none accent-primary"
                    checked={consent}
                    onChange={(event) => setConsent(event.target.checked)}
                  />
                  <span>我已阅读授权与风控说明，确认把虚拟资金全权交给投资顾问自动交易。</span>
                </label>
              )}
            </div>
          )}

          <div className="ck-form-actions mt-5">
            {step > 1 && (
              <Button type="button" variant="ghost" onClick={back}>
                <ArrowLeft aria-hidden="true" />
                上一步
              </Button>
            )}
            {step < 4 ? (
              <Button
                type="button"
                disabled={step === 1 && !cashReady}
                onClick={next}
              >
                下一步
                <ArrowRight aria-hidden="true" />
              </Button>
            ) : review ? (
              <Link className={buttonVariants({ size: 'sm' })} href="/paper">返回投资顾问</Link>
            ) : (
              <>
                <Button type="submit" disabled={busy || !consent || !cashReady}>
                  {busy ? '启动中…' : '确认授权并启动'}
                </Button>
                <span className="ck-inline-meta">启动后如无未结束委托，可暂停或重置。</span>
              </>
            )}
            {step > 1 && step < 4 && (
              <Button type="button" variant="ghost" onClick={() => setStep(4)}>
                跳过说明
              </Button>
            )}
          </div>
          {error && <p className="ck-form-error" role="alert">{error}</p>}
        </form>
      </section>
    </div>
  )
}
