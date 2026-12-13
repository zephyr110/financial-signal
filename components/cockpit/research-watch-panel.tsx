import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Hint } from '@/components/ui/hint'
import type { ResearchWatchTrigger, ResearchWatchView } from '@/lib/cockpit/types'
import { formatTimeWithDate } from '@/lib/cockpit/format'
import { http, httpErrorMessage } from '@/lib/http/client'
import { ConfirmDelete } from './confirm-delete'
import { EmptyState, SectionHeader } from './bits'

const TRIGGER_OPTIONS: Array<{ value: ResearchWatchTrigger; label: string }> = [
  { value: 'news', label: '新闻关键词' },
  { value: 'price', label: '价格波动' },
  { value: 'alert', label: '预警事件' },
]

const TRIGGER_LABEL: Record<ResearchWatchTrigger, string> = {
  news: '新闻关键词',
  price: '价格波动',
  alert: '预警事件',
}

const TRIGGER_HINT: Record<ResearchWatchTrigger, string> = {
  news: '在新闻标题与摘要里匹配关键词；关键词至少一条，可附带股票代码缩小范围。',
  price: '按收盘价单日涨跌幅触发；需要填写股票代码，阈值默认 5%。',
  alert: '命中所填代码的有效预警时触发；不填代码则不会产生命中。',
}

// 中英文逗号与空白都能分隔；服务端还会再做一次归一化和上限校验。
function splitList(value: string): string[] {
  return value.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean)
}

function watchMeta(watch: ResearchWatchView): string[] {
  const parts: string[] = []
  if (watch.codes.length > 0) parts.push(watch.codes.join('、'))
  if (watch.keywords.length > 0) parts.push(watch.keywords.join('、'))
  if (watch.triggerType === 'price' && watch.thresholdPct != null) parts.push(`±${watch.thresholdPct}%`)
  parts.push(`每日最多 ${watch.dailyLimit} 条`)
  return parts
}

export function ResearchWatchPanel() {
  const [watches, setWatches] = useState<ResearchWatchView[]>([])
  const [loading, setLoading] = useState(true)
  const [formOpen, setFormOpen] = useState(false)
  const [name, setName] = useState('')
  const [triggerType, setTriggerType] = useState<ResearchWatchTrigger>('news')
  const [codesText, setCodesText] = useState('')
  const [keywordsText, setKeywordsText] = useState('')
  const [thresholdPct, setThresholdPct] = useState('5')
  const [cooldownMinutes, setCooldownMinutes] = useState('720')
  const [dailyLimit, setDailyLimit] = useState('3')
  const [busy, setBusy] = useState(false)
  const [rowBusy, setRowBusy] = useState<string | null>(null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const mounted = useRef(true)

  const load = useCallback(async () => {
    const json = await http.get<{ data?: { watches?: ResearchWatchView[] } }>(
      '/api/cockpit/research-watches',
      { fallbackMessage: '读取研究值守失败。' },
    )
    if (!mounted.current) return
    setWatches(json.data?.watches ?? [])
  }, [])

  useEffect(() => {
    mounted.current = true
    load()
      .catch((err) => {
        if (mounted.current) setError(httpErrorMessage(err, '读取研究值守失败。'))
      })
      .finally(() => {
        if (mounted.current) setLoading(false)
      })
    return () => { mounted.current = false }
  }, [load])

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!name.trim()) {
      setError('先给值守规则起个名字。')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const json = await http.post<{ data?: { watches?: ResearchWatchView[] } }>(
        '/api/cockpit/research-watches',
        {
          name: name.trim(),
          triggerType,
          codes: splitList(codesText),
          keywords: splitList(keywordsText),
          thresholdPct: triggerType === 'price' ? Number(thresholdPct) : undefined,
          cooldownMinutes: Number(cooldownMinutes),
          dailyLimit: Number(dailyLimit),
        },
        { fallbackMessage: '创建研究值守失败。' },
      )
      if (json.data?.watches) setWatches(json.data.watches)
      setName('')
      setCodesText('')
      setKeywordsText('')
      setTriggerType('news')
      setThresholdPct('5')
      setCooldownMinutes('720')
      setDailyLimit('3')
      setFormOpen(false)
      setNotice('已创建研究值守；下一次新闻入库或手动扫描时开始匹配。')
    } catch (err) {
      setError(httpErrorMessage(err, '创建研究值守失败。'))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  async function scan(id?: string) {
    setBusy(!id)
    setRowBusy(id || null)
    setError(null)
    setNotice(null)
    try {
      const json = await http.post<{
        data?: { watches?: ResearchWatchView[]; scanned?: number; hits?: unknown[] }
      }>(
        '/api/cockpit/research-watches',
        id ? { action: 'scan', id } : { action: 'scan' },
        { fallbackMessage: '扫描研究值守失败。' },
      )
      if (json.data?.watches) setWatches(json.data.watches)
      const hits = Array.isArray(json.data?.hits) ? json.data.hits.length : 0
      setNotice(`扫描 ${json.data?.scanned ?? 0} 条规则，新增 ${hits} 条命中。`)
    } catch (err) {
      setError(httpErrorMessage(err, '扫描研究值守失败。'))
    } finally {
      if (mounted.current) {
        setBusy(false)
        setRowBusy(null)
      }
    }
  }

  async function toggle(watch: ResearchWatchView) {
    setRowBusy(watch.id)
    setError(null)
    setNotice(null)
    try {
      const json = await http.patch<{ data?: { watch?: ResearchWatchView } }>(
        '/api/cockpit/research-watches',
        { id: watch.id, enabled: !watch.enabled },
        { fallbackMessage: '更新研究值守失败。' },
      )
      const updated = json.data?.watch
      if (updated) {
        setWatches((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
        setNotice(updated.enabled ? '已启用该规则。' : '已暂停该规则；已有命中保留。')
      }
    } catch (err) {
      setError(httpErrorMessage(err, '更新研究值守失败。'))
    } finally {
      if (mounted.current) setRowBusy(null)
    }
  }

  async function remove(id: string) {
    setRowBusy(id)
    setError(null)
    setNotice(null)
    try {
      const json = await http.delete<{ data?: { watches?: ResearchWatchView[] } }>(
        '/api/cockpit/research-watches',
        { query: { id }, fallbackMessage: '删除研究值守失败。' },
      )
      if (json.data?.watches) setWatches(json.data.watches)
      setConfirmId(null)
      setNotice('已删除该规则及其命中记录。')
    } catch (err) {
      setError(httpErrorMessage(err, '删除研究值守失败。'))
    } finally {
      if (mounted.current) setRowBusy(null)
    }
  }

  return (
    <section className="ck-section" aria-labelledby="watches-title">
      <SectionHeader
        id="watches-title"
        title="研究值守"
        detail="按关键词、价格波动或预警做确定性匹配；命中进通知列表，不代替你判断。"
        action={(
          <span className="ck-inline-actions">
            <Button size="xs" variant="outline" type="button" disabled={busy} onClick={() => void scan()}>
              {busy ? '扫描中…' : '立即扫描'}
            </Button>
            <Button size="xs" type="button" onClick={() => setFormOpen((open) => !open)}>
              {formOpen ? '收起表单' : '新建规则'}
            </Button>
          </span>
        )}
      />
      {error && <p className="ck-form-error" role="alert">{error}</p>}
      {notice && <p className="ck-form-success" role="status">{notice}</p>}

      {formOpen && (
        <form className="ck-card ck-form" onSubmit={(event) => void create(event)}>
          <h3 className="ck-form-title">新建研究值守</h3>
          <p className="ck-form-hint">{TRIGGER_HINT[triggerType]}</p>
          <div className="ck-form-row ck-watch-form-grid">
            <div className="ck-field">
              <label className="ck-label" htmlFor="watch-rule-name">规则名称</label>
              <Input
                className="text-base md:text-sm"
                id="watch-rule-name"
                value={name}
                required
                maxLength={40}
                placeholder="例如：白酒行业政策动向"
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="ck-field">
              <label className="ck-label" htmlFor="watch-rule-trigger">触发方式</label>
              <Select
                items={TRIGGER_OPTIONS}
                value={triggerType}
                onValueChange={(value) => setTriggerType(value as ResearchWatchTrigger)}
              >
                <SelectTrigger id="watch-rule-trigger" className="text-base md:text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRIGGER_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="ck-field">
              <label className="ck-label" htmlFor="watch-rule-codes">股票代码（可选）</label>
              <Input
                className="text-base md:text-sm"
                id="watch-rule-codes"
                value={codesText}
                maxLength={300}
                placeholder="用逗号分隔，例如 600519, 000858"
                onChange={(event) => setCodesText(event.target.value)}
              />
            </div>
            <div className="ck-field">
              <label className="ck-label" htmlFor="watch-rule-keywords">关键词（新闻匹配）</label>
              <Input
                className="text-base md:text-sm"
                id="watch-rule-keywords"
                value={keywordsText}
                maxLength={300}
                placeholder="用逗号分隔，例如 白酒, 消费税"
                onChange={(event) => setKeywordsText(event.target.value)}
              />
            </div>
            {triggerType === 'price' && (
              <div className="ck-field">
                <label className="ck-label" htmlFor="watch-rule-threshold">单日涨跌幅阈值（%）</label>
                <Input
                  className="text-base md:text-sm"
                  id="watch-rule-threshold"
                  type="number"
                  inputMode="decimal"
                  min={1}
                  max={20}
                  step={0.5}
                  value={thresholdPct}
                  onChange={(event) => setThresholdPct(event.target.value)}
                />
              </div>
            )}
            <div className="ck-field">
              <label className="ck-label" htmlFor="watch-rule-cooldown">提醒冷却（分钟）</label>
              <Input
                className="text-base md:text-sm"
                id="watch-rule-cooldown"
                type="number"
                inputMode="numeric"
                min={5}
                max={10080}
                value={cooldownMinutes}
                onChange={(event) => setCooldownMinutes(event.target.value)}
              />
            </div>
            <div className="ck-field">
              <label className="ck-label" htmlFor="watch-rule-daily">每日提醒上限</label>
              <Input
                className="text-base md:text-sm"
                id="watch-rule-daily"
                type="number"
                inputMode="numeric"
                min={1}
                max={20}
                value={dailyLimit}
                onChange={(event) => setDailyLimit(event.target.value)}
              />
            </div>
          </div>
          <div className="ck-form-actions">
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? '创建中…' : '创建规则'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setFormOpen(false)}>
              取消
            </Button>
          </div>
        </form>
      )}

      {loading ? (
        <p className="ck-inline-meta">读取研究值守…</p>
      ) : watches.length === 0 ? (
        <EmptyState title="还没有研究值守规则">
          把需要持续关注的新闻关键词、价格波动或个股预警登记成规则；新闻入库和手动扫描时会去重匹配，命中后提醒一次。
        </EmptyState>
      ) : (
        <div className="ck-card ck-watch-list">
          {watches.map((watch) => (
            <article className="ck-watch-item" key={watch.id}>
              <div className="ck-watch-head">
                <span className="ck-watch-name">{watch.name}</span>
                <span className="ck-watch-tag">{TRIGGER_LABEL[watch.triggerType]}</span>
                {!watch.enabled && <span className="ck-audit-state">已暂停</span>}
                <span className="ck-inline-meta">
                  最近扫描 {watch.lastScanAt ? formatTimeWithDate(watch.lastScanAt) : '尚未'}
                  {watch.lastHitAt ? ` · 最近命中 ${formatTimeWithDate(watch.lastHitAt)}` : ''}
                </span>
              </div>
              <div className="ck-watch-meta">
                {watchMeta(watch).map((item) => (
                  <span className="ck-watch-chip" key={item}>{item}</span>
                ))}
              </div>
              {watch.recentHits.length > 0 && (
                <ul className="ck-watch-hits">
                  {watch.recentHits.slice(0, 3).map((hit) => (
                    <li key={hit.id}>
                      <span className="ck-watch-hit-time">{formatTimeWithDate(hit.createdAt)}</span>
                      <Hint content={hit.detail || undefined}>
                        <span className="ck-watch-hit-title">{hit.title}</span>
                      </Hint>
                    </li>
                  ))}
                </ul>
              )}
              <div className="ck-inline-actions ck-watch-actions">
                <Button
                  size="xs"
                  variant="outline"
                  type="button"
                  disabled={rowBusy === watch.id}
                  onClick={() => void scan(watch.id)}
                >
                  {rowBusy === watch.id ? '处理中…' : '扫描'}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  type="button"
                  disabled={rowBusy === watch.id}
                  onClick={() => void toggle(watch)}
                >
                  {watch.enabled ? '暂停' : '启用'}
                </Button>
                {confirmId === watch.id ? (
                  <ConfirmDelete
                    busy={rowBusy === watch.id}
                    error={null}
                    onConfirm={() => void remove(watch.id)}
                    onCancel={() => setConfirmId(null)}
                  />
                ) : (
                  <Button
                    size="xs"
                    variant="ghost"
                    type="button"
                    disabled={rowBusy === watch.id}
                    onClick={() => setConfirmId(watch.id)}
                  >
                    删除
                  </Button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  )
}
