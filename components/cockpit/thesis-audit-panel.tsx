import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import type {
  TaskRecord,
  ThesisAuditSuggestedPatch,
  ThesisAuditView,
  ThesisAuditVerdict,
} from '@/lib/cockpit/types'
import { formatTimeWithDate, thesisStatusLabel } from '@/lib/cockpit/format'
import { http, httpErrorMessage } from '@/lib/http/client'
import { EmptyState, SectionHeader } from './bits'

const VERDICT_LABEL: Record<ThesisAuditVerdict, string> = {
  healthy: '暂无变化',
  weakened: '证据走弱',
  broken: '论点被推翻',
  insufficient: '证据不足',
}

// 复用论点状态标签的配色：巡检结论只表达方向，不引入新色。
const VERDICT_TAG: Record<ThesisAuditVerdict, string> = {
  healthy: 'ck-tag-active',
  weakened: 'ck-tag-weakened',
  broken: 'ck-tag-broken',
  insufficient: 'ck-tag-review_due',
}

const KIND_LABEL: Record<string, string> = {
  thesis_evidence: '已有证据',
  news: '新闻',
  price: '行情',
  alert: '预警',
}

function patchText(patch: ThesisAuditSuggestedPatch): string {
  const parts: string[] = []
  if (patch.status) parts.push(`状态改为${thesisStatusLabel(patch.status)}`)
  if (patch.confidence) parts.push(`置信度改为${patch.confidence}`)
  return parts.join(' · ') || '调整论点状态'
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export function ThesisAuditPanel() {
  const [audits, setAudits] = useState<ThesisAuditView[]>([])
  const [loading, setLoading] = useState(true)
  const [running, setRunning] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const mounted = useRef(true)

  const load = useCallback(async () => {
    const json = await http.get<{ data?: { audits?: ThesisAuditView[] } }>(
      '/api/cockpit/thesis-audits',
      { query: { limit: 20 }, fallbackMessage: '读取巡检结果失败。' },
    )
    if (!mounted.current) return
    setAudits(json.data?.audits ?? [])
  }, [])

  useEffect(() => {
    mounted.current = true
    load()
      .catch((err) => {
        if (mounted.current) setError(httpErrorMessage(err, '读取巡检结果失败。'))
      })
      .finally(() => {
        if (mounted.current) setLoading(false)
      })
    return () => { mounted.current = false }
  }, [load])

  // 巡检是后台任务：轮询到终态再刷新列表，避免用户以为没反应。
  async function waitForTask(taskId: string): Promise<TaskRecord | null> {
    for (let i = 0; i < 40; i += 1) {
      await sleep(2500)
      if (!mounted.current) return null
      const json = await http.get<{ data?: TaskRecord }>(
        '/api/cockpit/tasks',
        { query: { id: taskId }, fallbackMessage: '查询巡检任务失败。' },
      )
      const task = json.data
      if (!task) return null
      if (task.status === 'succeeded' || task.status === 'failed' || task.status === 'canceled') return task
    }
    return null
  }

  async function run() {
    setRunning(true)
    setError(null)
    setNotice(null)
    try {
      const json = await http.post<{ data?: { task?: TaskRecord } }>(
        '/api/cockpit/thesis-audits',
        { action: 'run', limit: 2 },
        { fallbackMessage: '巡检请求失败。' },
      )
      const task = json.data?.task
      if (!task) {
        setError('巡检任务排队失败。')
        return
      }
      setNotice('已排队巡检；模型复核通常需要十几秒。')
      const done = await waitForTask(task.id)
      await load()
      if (!done) setNotice('巡检仍在后台执行，完成后刷新页面即可看到结果。')
      else if (done.status === 'failed') setError(`巡检失败：${done.error || '未知原因'}`)
      else if (done.status === 'canceled') setNotice('巡检已取消。')
      else if (done.result?.noLlm) setNotice('未配置模型，本次未执行巡检。')
      else setNotice(`巡检完成，复核 ${String(done.result?.reviewed ?? 0)} 条论点。`)
    } catch (err) {
      setError(httpErrorMessage(err, '巡检请求失败。'))
    } finally {
      if (mounted.current) setRunning(false)
    }
  }

  async function act(id: string, action: 'apply' | 'dismiss') {
    setBusyId(id)
    setError(null)
    setNotice(null)
    try {
      const json = await http.post<{ data?: { audits?: ThesisAuditView[] } }>(
        '/api/cockpit/thesis-audits',
        { action, id },
        { fallbackMessage: action === 'apply' ? '采纳失败。' : '忽略失败。' },
      )
      if (json.data?.audits) setAudits(json.data.audits)
      setNotice(action === 'apply' ? '已采纳建议并更新论点。' : '已忽略这条巡检。')
    } catch (err) {
      setError(httpErrorMessage(err, '操作失败，请稍后重试。'))
      // 建议过期等错误需要看到最新论点的巡检状态。
      void load().catch(() => {})
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  return (
    <section className="ck-section" aria-labelledby="audits-title">
      <SectionHeader
        id="audits-title"
        title="论点巡检"
        detail="模型只依据列出的证据复核；结论与建议由你决定是否采纳。"
        action={(
          <Button size="xs" variant="outline" type="button" disabled={running} onClick={() => void run()}>
            {running ? '巡检中…' : '立即巡检'}
          </Button>
        )}
      />
      {error && <p className="ck-form-error" role="alert">{error}</p>}
      {notice && <p className="ck-form-success" role="status">{notice}</p>}
      {loading ? (
        <p className="ck-inline-meta">读取巡检结果…</p>
      ) : audits.length === 0 ? (
        <EmptyState title="还没有巡检结果">
          收盘后会按最久未复核的论点自动巡检；也可以点「立即巡检」，按新闻、行情与预警证据复核最多两条论点。
        </EmptyState>
      ) : (
        <div className="ck-card ck-audit-list">
          {audits.map((audit) => {
            const patch = audit.suggestedPatch
            const canApply = Boolean(patch) && !audit.appliedAt && !audit.stale
            return (
              <article className="ck-audit-item" key={audit.id}>
                <div className="ck-audit-head">
                  <span className={`ck-audit-tag ${VERDICT_TAG[audit.verdict]}`}>
                    {VERDICT_LABEL[audit.verdict]}
                  </span>
                  <Link className="ck-journal-code" href={`/stock/${encodeURIComponent(audit.thesisCode)}`}>
                    {audit.thesisCode}
                  </Link>
                  <span className="ck-audit-title">{audit.thesisTitle}</span>
                  <span className="ck-inline-meta">{formatTimeWithDate(audit.createdAt)}</span>
                  {audit.appliedAt && <span className="ck-audit-state">已采纳</span>}
                  {audit.stale && !audit.appliedAt && <span className="ck-audit-state">建议已过期</span>}
                </div>
                <p className="ck-audit-summary">{audit.summary}</p>
                {audit.evidence.length > 0 && (
                  <ul className="ck-audit-evidence">
                    {audit.evidence.map((item) => (
                      <li key={item.ref}>
                        <span className="ck-audit-ref">{item.ref}</span>
                        <span className="ck-audit-kind">{KIND_LABEL[item.kind] || item.kind}</span>
                        <span className="ck-audit-ev-body">
                          {item.url ? (
                            <a className="ck-link" href={item.url} target="_blank" rel="noreferrer">
                              {item.detail}
                            </a>
                          ) : item.detail}
                          {item.note && <span className="ck-audit-ev-note">{item.note}</span>}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {patch && (
                  <div className="ck-audit-suggest">
                    <span className="ck-audit-suggest-label">建议：{patchText(patch)}</span>
                    {patch.reason && <span className="ck-audit-suggest-reason">{patch.reason}</span>}
                  </div>
                )}
                {audit.stale && !audit.appliedAt && (
                  <p className="ck-audit-hint">论点在巡检后被编辑，这条建议不再适用；需要时重新巡检。</p>
                )}
                {!audit.appliedAt && (
                  <div className="ck-inline-actions ck-audit-actions">
                    {canApply && (
                      <Button
                        size="xs"
                        type="button"
                        disabled={busyId === audit.id}
                        onClick={() => void act(audit.id, 'apply')}
                      >
                        {busyId === audit.id ? '处理中…' : '采纳建议'}
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="ghost"
                      type="button"
                      disabled={busyId === audit.id}
                      onClick={() => void act(audit.id, 'dismiss')}
                    >
                      忽略
                    </Button>
                  </div>
                )}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
