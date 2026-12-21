import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { TaskRecord } from '@/lib/cockpit/types'
import type { InvestigationView, ResearchPlayPlan, ResearchPlayTemplate } from '@/lib/desk/types'
import { formatTimeWithDate } from '@/lib/cockpit/format'
import { http, httpErrorMessage } from '@/lib/http/client'
import { Disclosure, EmptyState, SectionHeader } from './bits'

const TEMPLATE_OPTIONS: Array<{ value: ResearchPlayTemplate; label: string }> = [
  { value: 'symbol_track', label: '个股季度跟踪' },
  { value: 'industry_event', label: '行业事件追踪' },
]

const TEMPLATE_HINT: Record<ResearchPlayTemplate, string> = {
  symbol_track: '围绕一只已收录的个股，核查经营指引、价格位置与行业相对强弱。',
  industry_event: '围绕一个行业，核查事件时间线、近 5 个交易日广度动量与产业链影响。',
}

const STATUS_LABEL: Record<InvestigationView['status'], string> = {
  queued: '排队中',
  running: '执行中',
  succeeded: '已完成',
  failed: '失败',
}

const STEP_KIND_LABEL: Record<string, string> = {
  plan: '计划',
  evidence: '证据',
  counter: '反证',
  reason: '推理',
  tool: '工具',
  fallback: '收口',
  conclusion: '结论',
  budget: '预算',
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function progressText(play: InvestigationView): string {
  if (play.status === 'queued') return '等待执行'
  if (play.status === 'running') return `已用 ${play.stepsUsed} 步 · ${play.progress}%`
  if (play.status === 'failed') return '可重试'
  return `${play.stepsUsed} 步 · ${formatTimeWithDate(play.finishedAt || play.createdAt)}`
}

export function ResearchPlayPanel() {
  const [plays, setPlays] = useState<InvestigationView[]>([])
  const [loading, setLoading] = useState(true)
  const [formOpen, setFormOpen] = useState(false)
  const [template, setTemplate] = useState<ResearchPlayTemplate>('symbol_track')
  const [code, setCode] = useState('')
  const [industry, setIndustry] = useState('')
  const [focus, setFocus] = useState('')
  const [plan, setPlan] = useState<ResearchPlayPlan | null>(null)
  const [planning, setPlanning] = useState(false)
  const [starting, setStarting] = useState(false)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const mounted = useRef(true)

  const load = useCallback(async () => {
    const json = await http.get<{ data?: { plays?: InvestigationView[] } }>(
      '/api/cockpit/research-plays',
      { query: { limit: 10 }, fallbackMessage: '读取研究任务失败。' },
    )
    if (!mounted.current) return
    setPlays(json.data?.plays ?? [])
  }, [])

  useEffect(() => {
    mounted.current = true
    load()
      .catch((err) => {
        if (mounted.current) setError(httpErrorMessage(err, '读取研究任务失败。'))
      })
      .finally(() => {
        if (mounted.current) setLoading(false)
      })
    return () => { mounted.current = false }
  }, [load])

  function inputs() {
    return {
      template,
      code: template === 'symbol_track' ? code.trim() : undefined,
      industry: template === 'industry_event' ? industry.trim() : undefined,
      focus: focus.trim() || undefined,
    }
  }

  // 输入一改，旧预览就不再可信；确认按钮随预览一起清掉。
  function invalidatePlan() {
    setPlan(null)
    setError(null)
    setNotice(null)
  }

  async function generatePlan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPlanning(true)
    setError(null)
    setNotice(null)
    try {
      const json = await http.post<{ data?: { plan?: ResearchPlayPlan } }>(
        '/api/cockpit/research-plays',
        { action: 'plan', ...inputs() },
        { fallbackMessage: '生成研究计划失败。' },
      )
      if (!json.data?.plan) {
        setError('生成研究计划失败。')
        return
      }
      setPlan(json.data.plan)
    } catch (err) {
      setError(httpErrorMessage(err, '生成研究计划失败。'))
    } finally {
      if (mounted.current) setPlanning(false)
    }
  }

  // 研究任务是后台任务：轮询到终态再刷新列表，避免用户以为没反应。
  async function waitForPlay(id: string): Promise<InvestigationView | null> {
    for (let i = 0; i < 40; i += 1) {
      await sleep(2500)
      if (!mounted.current) return null
      const json = await http.get<{ data?: { investigation?: InvestigationView } }>(
        '/api/cockpit/research-plays',
        { query: { id }, fallbackMessage: '查询研究任务失败。' },
      )
      const current = json.data?.investigation
      if (!current) return null
      if (current.status === 'succeeded' || current.status === 'failed') {
        // 轮询期间列表要保持最新（后台任务也可能由定时器推进）。
        setPlays((prev) => prev.map((item) => (item.id === current.id ? current : item)))
        return current
      }
    }
    return null
  }

  async function start() {
    if (!plan) return
    setStarting(true)
    setError(null)
    setNotice(null)
    try {
      const json = await http.post<{
        data?: { investigation?: InvestigationView; created?: boolean; task?: TaskRecord | null }
      }>(
        '/api/cockpit/research-plays',
        { action: 'start', ...inputs() },
        { fallbackMessage: '开始研究任务失败。' },
      )
      const investigation = json.data?.investigation
      if (!investigation) {
        setError('研究任务入队失败。')
        return
      }
      setPlan(null)
      setFormOpen(false)
      await load()
      if (!json.data?.created) {
        setNotice('今天已有相同目标与关注点的研究任务，已在下方列表定位；查看结论即可。')
        return
      }
      setNotice('已开始执行研究计划；模型会按确认的问题清单逐条回答。')
      const done = await waitForPlay(investigation.id)
      await load()
      if (!done) setNotice('研究任务仍在后台执行，完成后刷新页面即可看到结论。')
      else if (done.status === 'failed') setError(`研究任务失败：${done.errorMessage || '未知原因'}`)
      else setNotice('研究任务完成；结论在列表里展开查看，反方证据与数据缺口一并保留。')
    } catch (err) {
      setError(httpErrorMessage(err, '开始研究任务失败。'))
    } finally {
      if (mounted.current) setStarting(false)
    }
  }

  async function retry(play: InvestigationView) {
    setRetryingId(play.id)
    setError(null)
    setNotice(null)
    try {
      const json = await http.post<{ data?: { investigation?: InvestigationView } }>(
        '/api/cockpit/research-plays',
        { action: 'retry', id: play.id },
        { fallbackMessage: '重试研究任务失败。' },
      )
      const investigation = json.data?.investigation
      if (!investigation) {
        setError('重试研究任务失败。')
        return
      }
      setPlays((prev) => prev.map((item) => (item.id === investigation.id ? investigation : item)))
      setNotice('已重新排队；执行会从上次中断的步骤续跑。')
      const done = await waitForPlay(investigation.id)
      await load()
      if (!done) setNotice('研究任务仍在后台执行，完成后刷新页面即可看到结论。')
      else if (done.status === 'failed') setError(`研究任务失败：${done.errorMessage || '未知原因'}`)
      else setNotice('研究任务完成。')
    } catch (err) {
      setError(httpErrorMessage(err, '重试研究任务失败。'))
    } finally {
      if (mounted.current) setRetryingId(null)
    }
  }

  const busy = planning || starting

  return (
    <section className="ck-section" aria-labelledby="plays-title">
      <SectionHeader
        id="plays-title"
        title="研究任务"
        detail="先看计划再执行：问题清单、数据来源与预算确认后才开始，结论必须逐条回答计划问题。"
        action={(
          <Button
            size="xs"
            type="button"
            onClick={() => setFormOpen((open) => !open)}
          >
            {formOpen ? '收起表单' : '新建研究任务'}
          </Button>
        )}
      />
      {error && <p className="ck-form-error" role="alert">{error}</p>}
      {notice && <p className="ck-form-success" role="status">{notice}</p>}

      {formOpen && (
        <form className="ck-card ck-form" onSubmit={(event) => void generatePlan(event)}>
          <h3 className="ck-form-title">研究计划</h3>
          <p className="ck-form-hint">{TEMPLATE_HINT[template]}</p>
          <div className="ck-form-row ck-play-form-grid">
            <div className="ck-field">
              <label className="ck-label" htmlFor="play-template">研究模板</label>
              <Select
                items={TEMPLATE_OPTIONS}
                value={template}
                onValueChange={(value) => {
                  setTemplate(value as ResearchPlayTemplate)
                  invalidatePlan()
                }}
              >
                <SelectTrigger id="play-template" className="text-base md:text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TEMPLATE_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {template === 'symbol_track' ? (
              <div className="ck-field">
                <label className="ck-label" htmlFor="play-code">股票代码</label>
                <Input
                  className="text-base md:text-sm"
                  id="play-code"
                  value={code}
                  required
                  maxLength={20}
                  placeholder="例如 600519 或 600519.SH"
                  onChange={(event) => { setCode(event.target.value); invalidatePlan() }}
                />
              </div>
            ) : (
              <div className="ck-field">
                <label className="ck-label" htmlFor="play-industry">行业名称</label>
                <Input
                  className="text-base md:text-sm"
                  id="play-industry"
                  value={industry}
                  required
                  maxLength={40}
                  placeholder="例如 白酒"
                  onChange={(event) => { setIndustry(event.target.value); invalidatePlan() }}
                />
              </div>
            )}
            <div className="ck-field ck-play-focus">
              <label className="ck-label" htmlFor="play-focus">补充关注（可选）</label>
              <Input
                className="text-base md:text-sm"
                id="play-focus"
                value={focus}
                maxLength={120}
                placeholder="例如 消费税传闻对新品的影响"
                onChange={(event) => { setFocus(event.target.value); invalidatePlan() }}
              />
            </div>
          </div>
          <div className="ck-form-actions">
            <Button type="submit" size="sm" disabled={busy}>
              {planning ? '生成中…' : plan ? '重新生成计划' : '生成计划'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => { setFormOpen(false); setPlan(null) }}
            >
              取消
            </Button>
          </div>

          {plan && (
            <div className="ck-play-plan" aria-label="研究计划预览">
              <h4 className="ck-play-plan-title">{plan.title}</h4>
              <ol className="ck-play-questions">
                {plan.questions.map((question, index) => (
                  <li key={`${index}-${question}`}>{question}</li>
                ))}
              </ol>
              <div className="ck-play-sources">
                {plan.sources.map((source) => (
                  <span className="ck-watch-chip" key={source}>{source}</span>
                ))}
              </div>
              <p className="ck-play-estimate">{plan.estimate.note}</p>
              <div className="ck-form-actions">
                <Button type="button" size="sm" disabled={busy} onClick={() => void start()}>
                  {starting ? '执行中…' : '确认并开始'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setPlan(null)}
                >
                  放弃计划
                </Button>
              </div>
            </div>
          )}
        </form>
      )}

      {loading ? (
        <p className="ck-inline-meta">读取研究任务…</p>
      ) : plays.length === 0 ? (
        <EmptyState title="还没有研究任务">
          选一个模板生成研究计划，核对问题与数据来源后再开始。执行时最多 8 轮工具调用、90 秒，失败可从断点重试。
        </EmptyState>
      ) : (
        <div className="ck-card ck-play-list">
          {plays.map((play) => {
            const title = play.plan?.title || play.question
            return (
              <article className="ck-play-item" key={play.id}>
                <div className="ck-play-head">
                  <span className={`ck-play-status is-${play.status}`}>{STATUS_LABEL[play.status] ?? play.status}</span>
                  {play.symbolCode ? (
                    <Link className="ck-journal-code" href={`/stock/${encodeURIComponent(play.symbolCode)}`}>
                      {play.symbolCode}
                    </Link>
                  ) : play.industry ? (
                    <span className="ck-play-industry">{play.industry}</span>
                  ) : null}
                  <span className="ck-play-title">{title}</span>
                  <span className="ck-inline-meta">
                    {formatTimeWithDate(play.createdAt)} · {progressText(play)}
                  </span>
                </div>
                {play.status === 'running' && (
                  <div className="ck-play-progress" aria-hidden="true">
                    <span style={{ width: `${Math.max(2, Math.min(100, play.progress))}%` }} />
                  </div>
                )}
                {play.conclusion && (
                  <p className="ck-play-conclusion">{play.conclusion}</p>
                )}
                {play.errorMessage && (
                  <p className="ck-form-error">{play.errorMessage}</p>
                )}
                <div className="ck-play-foot">
                  {play.steps.length > 0 && (
                    <Disclosure
                      title="执行步骤"
                      hint={`${play.steps.length} 步`}
                      className="ck-play-steps"
                    >
                      <ol className="ck-play-step-list">
                        {play.steps.map((step) => (
                          <li key={step.stepNo}>
                            <span className="ck-play-step-kind">
                              {STEP_KIND_LABEL[step.kind] || step.kind}
                            </span>
                            <span className="ck-play-step-digest">{step.digest}</span>
                          </li>
                        ))}
                      </ol>
                    </Disclosure>
                  )}
                  {play.status === 'failed' && (
                    <div className="ck-inline-actions">
                      <Button
                        size="xs"
                        variant="outline"
                        type="button"
                        disabled={retryingId === play.id}
                        onClick={() => void retry(play)}
                      >
                        {retryingId === play.id ? '重试中…' : '重试'}
                      </Button>
                    </div>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
