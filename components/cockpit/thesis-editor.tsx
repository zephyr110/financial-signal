import { useRef, useState, type FormEvent } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import type { ThesisStatus, ThesisView } from '@/lib/cockpit/types'
import { thesisStatusLabel } from '@/lib/cockpit/format'
import { DEMO_THESIS_ID_PREFIX } from '@/lib/cockpit/demo-markers'
import {
  EVIDENCE_DIRECTION_ITEMS,
  EVIDENCE_MAX_ITEMS,
  EVIDENCE_SOURCE_ID_MAX,
  EVIDENCE_SUMMARY_MAX,
  type EvidenceDirection,
} from '@/lib/cockpit/thesis-evidence'
import { Button, buttonVariants } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { http, httpErrorMessage } from '@/lib/http/client'
import { closeDisclosure } from './bits'
import { ConfirmDelete } from './confirm-delete'

const STATUS_OPTIONS: ThesisStatus[] = ['active', 'strengthened', 'weakened', 'broken', 'review_due']
const STATUS_ITEMS = STATUS_OPTIONS.map((status) => ({ value: status, label: thesisStatusLabel(status) }))
const CONFIDENCE_ITEMS = [
  { value: '低', label: '低' },
  { value: '中', label: '中' },
  { value: '高', label: '高' },
]

type EvidenceDraft = {
  key: string
  direction: EvidenceDirection
  summary: string
  sourceDocumentId: string
  observedAt: string
}

export function ThesisComposer({ initial, embedded = false }: { initial?: ThesisView; embedded?: boolean }) {
  const router = useRouter()
  const editing = Boolean(initial)
  const formRef = useRef<HTMLFormElement>(null)
  const [code, setCode] = useState(initial?.code || '')
  const [title, setTitle] = useState(initial?.title || '')
  const [claim, setClaim] = useState(initial?.claim || '')
  const [horizon, setHorizon] = useState(initial?.horizon || '')
  const [status, setStatus] = useState<ThesisStatus>(initial?.status || 'active')
  const [confidence, setConfidence] = useState(initial?.confidence || '中')
  const [invalidation, setInvalidation] = useState((initial?.invalidation || []).join('\n'))
  const draftKey = useRef(0)
  const [evidenceRows, setEvidenceRows] = useState<EvidenceDraft[]>(
    (initial?.evidence || []).map((item) => ({
      key: `evidence-${item.id}`,
      direction: item.direction,
      summary: item.summary,
      sourceDocumentId: item.sourceDocumentId || '',
      observedAt: item.observedAt || '',
    })),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function updateEvidence(index: number, patch: Partial<EvidenceDraft>) {
    setEvidenceRows((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  function removeEvidence(index: number) {
    setEvidenceRows((rows) => rows.filter((_, i) => i !== index))
  }

  function addEvidence() {
    // 稳定 key：删除中间行时不能按位置复用节点，否则输入框内容会错位。
    const key = `draft-${draftKey.current++}`
    setEvidenceRows((rows) => (
      rows.length >= EVIDENCE_MAX_ITEMS
        ? rows
        : [...rows, { key, direction: 'support', summary: '', sourceDocumentId: '', observedAt: '' }]
    ))
  }

  function resetForm() {
    setCode('')
    setTitle('')
    setClaim('')
    setHorizon('')
    setStatus('active')
    setConfidence('中')
    setInvalidation('')
    setEvidenceRows([])
    setError(null)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    setError(null)
    const lines = invalidation.split('\n').map((line) => line.trim()).filter(Boolean)
    if (lines.length === 0) {
      setError('至少写一条失效条件。')
      return
    }
    // 已保存的证据清空摘要后会被提交过滤掉，等于悄悄删除；明确拦下请用户点「移除」。
    if (evidenceRows.some((row) => row.key.startsWith('evidence-') && !row.summary.trim())) {
      setError('已保存的证据不能清空摘要；不需要请点「移除」。')
      return
    }
    setBusy(true)
    try {
      await http.post('/api/cockpit/theses', {
        id: initial?.id,
        code: code.trim(),
        title: title.trim(),
        claim: claim.trim(),
        horizon: horizon.trim(),
        status,
        confidence,
        invalidation: lines,
        evidence: evidenceRows
          .map((row) => ({
            direction: row.direction,
            summary: row.summary.trim(),
            sourceDocumentId: row.sourceDocumentId.trim() || undefined,
            // 原样带回观察时间；缺省会被服务端回填为保存时刻。
            observedAt: row.observedAt.trim() || undefined,
          }))
          .filter((row) => row.summary),
      }, { fallbackMessage: '保存论点失败。' })
      // 表单收在 Disclosure 里；保存后收起并清空草稿，避免误重复提交。
      if (!editing) resetForm()
      closeDisclosure(form)
      await router.replace('/agent?tab=research', undefined, { scroll: false })
    } catch (error) {
      setError(httpErrorMessage(error, '网络连接失败，未保存论点。'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="ck-card ck-form"
      id="thesis-composer"
      ref={formRef}
      onSubmit={(event) => void submit(event)}
    >
      {!embedded && <h2 className="ck-form-title">{editing ? '编辑研究论点' : '新建研究论点'}</h2>}
      <p className="ck-form-hint">论点只能引用已入库的证据；数字、来源与置信度以表单填写为准。</p>
      <div className="ck-form-row">
        <div className="ck-field">
          <label className="ck-label" htmlFor="thesis-code">股票代码</label>
          <Input
            className="text-base md:text-sm"
            id="thesis-code"
            value={code}
            required
            maxLength={12}
            placeholder="例如 600519.SH"
            onChange={(event) => setCode(event.target.value)}
          />
        </div>
        <div className="ck-field">
          <label className="ck-label" htmlFor="thesis-title">论点名称</label>
          <Input
            className="text-base md:text-sm"
            id="thesis-title"
            value={title}
            required
            maxLength={80}
            placeholder="例如 高端白酒需求韧性"
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <div className="ck-field">
          <label className="ck-label" htmlFor="thesis-horizon">时间范围</label>
          <Input
            className="text-base md:text-sm"
            id="thesis-horizon"
            value={horizon}
            required
            maxLength={40}
            placeholder="例如 未来两个季度"
            onChange={(event) => setHorizon(event.target.value)}
          />
        </div>
        <div className="ck-field">
          <label className="ck-label" htmlFor="thesis-status">状态</label>
          <Select
            items={STATUS_ITEMS}
            value={status}
            onValueChange={(value) => setStatus(value as ThesisStatus)}
          >
            <SelectTrigger id="thesis-status" className="text-base md:text-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATUS_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="ck-field">
          <label className="ck-label" htmlFor="thesis-confidence">置信度</label>
          <Select
            items={CONFIDENCE_ITEMS}
            value={confidence}
            onValueChange={(value) => setConfidence(value as '低' | '中' | '高')}
          >
            <SelectTrigger id="thesis-confidence" className="text-base md:text-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CONFIDENCE_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="ck-field ck-field-full">
          <label className="ck-label" htmlFor="thesis-claim">主张</label>
          <Textarea
            className="min-h-20 text-base md:text-sm"
            id="thesis-claim"
            value={claim}
            required
            maxLength={300}
            placeholder="一句话写明你认为会发生什么，以及为什么。"
            onChange={(event) => setClaim(event.target.value)}
          />
        </div>
        <div className="ck-field ck-field-full">
          <label className="ck-label" htmlFor="thesis-invalidation">失效条件（每行一条）</label>
          <Textarea
            className="min-h-20 text-base md:text-sm"
            id="thesis-invalidation"
            value={invalidation}
            required
            placeholder={'例如：连续两个季度毛利率低于 60%\n例如：核心产品批价跌破 800 元'}
            onChange={(event) => setInvalidation(event.target.value)}
          />
        </div>
        <div className="ck-field ck-field-full">
          <span className="ck-label">支撑 / 反方证据（条数会显示在论点卡片上）</span>
          {evidenceRows.length === 0 && (
            <p className="ck-form-hint">还没有证据条目；复盘时对照。</p>
          )}
          {evidenceRows.map((item, index) => (
            <div key={item.key} className="flex flex-col gap-2 md:flex-row md:items-center">
              <Select
                items={EVIDENCE_DIRECTION_ITEMS}
                value={item.direction}
                onValueChange={(value) => updateEvidence(index, { direction: value as EvidenceDraft['direction'] })}
              >
                <SelectTrigger className="w-full md:w-24" aria-label={`证据 ${index + 1} 方向`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {EVIDENCE_DIRECTION_ITEMS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                className="flex-1 text-base md:text-sm"
                value={item.summary}
                maxLength={EVIDENCE_SUMMARY_MAX}
                placeholder="证据摘要，如：Q3 批价环比回升 5%"
                aria-label={`证据 ${index + 1} 摘要`}
                onChange={(event) => updateEvidence(index, { summary: event.target.value })}
              />
              <Input
                className="w-full text-base md:w-44 md:text-sm"
                value={item.sourceDocumentId}
                maxLength={EVIDENCE_SOURCE_ID_MAX}
                placeholder="来源文档 ID（可选）"
                aria-label={`证据 ${index + 1} 来源文档`}
                onChange={(event) => updateEvidence(index, { sourceDocumentId: event.target.value })}
              />
              <Button type="button" variant="ghost" size="sm" onClick={() => removeEvidence(index)}>
                移除
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={addEvidence}
            disabled={evidenceRows.length >= EVIDENCE_MAX_ITEMS}
          >
            添加证据
          </Button>
        </div>
      </div>
      <div className="ck-form-actions">
        <Button type="submit" disabled={busy}>
          {busy ? '保存中…' : editing ? '保存修改' : '建立论点'}
        </Button>
        <Button
          variant="ghost"
          type="button"
          disabled={busy}
          onClick={() => {
            if (editing) {
              void router.replace('/agent?tab=research')
              return
            }
            closeDisclosure(formRef.current)
          }}
        >
          取消
        </Button>
      </div>
      {error && <p className="ck-form-error" role="alert">{error}</p>}
    </form>
  )
}

export function ThesisActions({ thesis }: { thesis: ThesisView }) {
  const router = useRouter()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (thesis.id.startsWith(DEMO_THESIS_ID_PREFIX)) {
    return <span className="ck-inline-meta">示例论点只读</span>
  }

  async function remove() {
    setBusy(true)
    setError(null)
    let removed = false
    try {
      await http.delete('/api/cockpit/theses', {
        query: { id: thesis.id },
        fallbackMessage: '删除论点失败。',
      })
      removed = true
      setConfirming(false)
      await router.replace('/agent?tab=research', undefined, { scroll: false })
    } catch (error) {
      // 写入成功后的刷新失败必须与写入失败分开报，否则会误说「未删除」。
      setError(removed
        ? '论点已删除，但页面刷新失败；手动刷新页面即可。'
        : httpErrorMessage(error, '网络连接失败，未删除。'))
    } finally {
      setBusy(false)
    }
  }

  if (!confirming) {
    return (
      <span className="ck-inline-actions">
        <Link
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
          href={`/agent?tab=research&edit=${encodeURIComponent(thesis.id)}`}
        >
          编辑
        </Link>
        <Button variant="ghost" size="sm" type="button" onClick={() => setConfirming(true)}>
          删除
        </Button>
        {error && <span className="ck-form-error" role="alert">{error}</span>}
      </span>
    )
  }
  return (
    <ConfirmDelete
      busy={busy}
      error={error}
      onConfirm={() => void remove()}
      onCancel={() => {
        setConfirming(false)
        setError(null)
      }}
    />
  )
}
