import { useCallback, useEffect, useState } from 'react'
import { Archive, Brain, Check, ChevronDown, Loader2, Plus, ShieldCheck, Trash2, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Hint } from '@/components/ui/hint'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import type { AgentActionView } from '@/lib/agent/actions'
import type { AgentMemoryView, MemoryScope } from '@/lib/agent/memory'
import { memoryActionSummary, memoryTitle } from '@/lib/agent/memory-display'
import type { AgentProjectView } from '@/lib/agent/projects'
import { dateShanghai, formatShortDate, formatTime, thesisStatusLabel } from '@/lib/cockpit/format'
import { cn } from '@/lib/utils'
import { TASK_LABEL } from '@/lib/cockpit/task-labels'
import { WATCH_TRIGGER_LABELS, industryDisplayList } from '@/lib/constants'
import { deskApi } from './api'
import { EmptyHint } from './ui'
import { sanitizeErrorMessage } from '@/lib/safe-json'

const ACTION_LABEL: Record<AgentActionView['type'], string> = {
  watch_event: '关注事件',
  create_task: '创建任务',
  pin_project: '加入项目',
  save_memory: '保存记忆',
  watchlist_add: '加入自选',
  watchlist_remove: '移出自选',
  watchlist_note: '修改自选备注',
  thesis_update: '更新研究论点',
  journal_update: '更新研究日志',
  research_watch_add: '添加研究值守',
  research_watch_remove: '删除研究值守',
  research_play_add: '开始研究任务',
}

const SCOPE_LABEL: Record<MemoryScope, string> = {
  user: '用户偏好',
  project: '项目',
  industry: '行业',
  symbol: '个股',
}

// 侧栏没有项目选择器，project 记忆必然因缺 projectId 被拒，只提供能直接创建的 scope。
const CREATABLE_SCOPES: MemoryScope[] = ['user', 'industry', 'symbol']
const SCOPE_ITEMS = CREATABLE_SCOPES.map((scope) => ({ value: scope, label: SCOPE_LABEL[scope] }))

const TASK_PARAM_LABELS: Record<string, string> = {
  code: '代码',
  symbol: '个股',
  question: '问题',
  tradeDate: '交易日',
  date: '日期',
  horizon: '期限',
  focus: '关注点',
  days: '天数',
  industry: '行业',
  title: '标题',
}

function actionSummary(action: AgentActionView): string {
  const payload = action.payload
  switch (action.type) {
    case 'watch_event':
      return [payload.title, payload.code].filter(Boolean).map(String).join(' · ') || '关注项'
    case 'create_task': {
      const type = String(payload.type || '')
      const paramKeys = payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params)
        ? Object.keys(payload.params as Record<string, unknown>)
        : []
      const suffix = paramKeys.length === 0
        ? ''
        : paramKeys.every((key) => key in TASK_PARAM_LABELS)
          ? `（${paramKeys.map((key) => TASK_PARAM_LABELS[key]).join('、')}）`
          : `（${paramKeys.length} 项参数）`
      return `${TASK_LABEL[type] ?? (type ? '自定义任务' : '任务')}${suffix}`
    }
    case 'pin_project':
      return String(payload.title || payload.note || '加入研究项目')
    case 'save_memory':
      return memoryActionSummary(payload)
    case 'watchlist_add': {
      const target = [payload.code, payload.name].filter(Boolean).map(String).join(' ') || '未指定'
      return `加入自选：${target}${payload.note ? ` · 备注：${String(payload.note)}` : ''}`
    }
    case 'watchlist_remove':
      return `移出自选：${[payload.code, payload.name].filter(Boolean).map(String).join(' ') || '未指定'}`
    case 'watchlist_note': {
      const target = [payload.code, payload.name].filter(Boolean).map(String).join(' ') || '未指定'
      return `修改自选备注：${target} · ${payload.note ? String(payload.note) : '清空备注'}`
    }
    case 'thesis_update': {
      const patch = payload.patch && typeof payload.patch === 'object'
        ? payload.patch as Record<string, unknown>
        : {}
      const changes = Object.entries(patch).map(([key, value]) => {
        if (key === 'status') return `状态→${thesisStatusLabel(String(value))}`
        if (key === 'confidence') return `置信度→${String(value)}`
        if (key === 'code') return `代码→${String(value)}`
        if (key === 'title') return `标题→${String(value)}`
        if (key === 'horizon') return `期限→${String(value)}`
        if (key === 'claim') return '主张已更新'
        if (key === 'invalidation') return '失效条件已更新'
        return `${key} 已更新`
      })
      return `更新论点「${String(payload.label || '')}」：${changes.join('，')}`
    }
    case 'journal_update': {
      const target = payload.label ? `（${String(payload.label)}）` : ''
      return `更新日志${target}：${payload.outcomeNote ? String(payload.outcomeNote).slice(0, 60) : '清除复盘备注'}`
    }
    case 'research_watch_add': {
      const trigger = String(payload.triggerType || '')
      const triggerLabel = trigger ? (WATCH_TRIGGER_LABELS[trigger] ?? '自定义触发') : ''
      return `创建研究值守：${String(payload.name || '未命名')}${triggerLabel ? ` · ${triggerLabel}` : ''}`
    }
    case 'research_watch_remove':
      return `删除研究值守：${String(payload.name || payload.watchId || '未命名')}`
    case 'research_play_add':
      return `开始研究任务：${String(payload.title || [payload.code, payload.industry].filter(Boolean).map(String).join(' ') || '未指定')}${payload.focus ? ` · ${String(payload.focus)}` : ''}`
    default:
      return '待确认动作'
  }
}

/** 接口 limit=20；达到上限时计数带 +，表示实际可能更多。 */
function tabCount(n: number): string {
  return n >= 20 ? '20+' : String(n)
}

export function SideRail({ onChanged }: { onChanged?: () => void }) {
  const [tab, setTab] = useState('actions')
  const [actions, setActions] = useState<AgentActionView[]>([])
  const [projects, setProjects] = useState<AgentProjectView[]>([])
  const [memories, setMemories] = useState<AgentMemoryView[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  const [projectName, setProjectName] = useState('')
  const [projectThesis, setProjectThesis] = useState('')
  const [memoryScope, setMemoryScope] = useState<MemoryScope>('user')
  const [memoryKey, setMemoryKey] = useState('')
  const [memoryValue, setMemoryValue] = useState('')
  const [expandedMemoryId, setExpandedMemoryId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [actionData, projectData, memoryData] = await Promise.all([
        deskApi<{ actions: AgentActionView[] }>('/api/agent-actions?status=proposed&limit=20'),
        deskApi<{ projects: AgentProjectView[] }>('/api/agent-projects?status=active&limit=20'),
        deskApi<{ memories: AgentMemoryView[] }>('/api/agent-memory?limit=20'),
      ])
      setActions(actionData.actions)
      setProjects(projectData.projects)
      setMemories(memoryData.memories)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const decide = async (action: AgentActionView, decision: 'confirm' | 'reject') => {
    setBusy(action.id)
    setError('')
    try {
      const data = await deskApi<{ action: AgentActionView }>('/api/agent-actions', {
        method: 'PATCH',
        body: JSON.stringify({ id: action.id, decision }),
      })
      setActions((prev) => prev.filter((item) => item.id !== action.id))
      if (decision === 'confirm') {
        // 接口 200 也可能是执行失败/已过期，必须看动作最终状态再报成功。
        if (data.action.status === 'confirmed') onChanged?.()
        else setError(data.action.errorMessage ? sanitizeErrorMessage(data.action.errorMessage) : (data.action.status === 'expired' ? '动作已过期，请重新发起。' : '动作执行失败，请重试。'))
      }
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const createProject = async () => {
    const name = projectName.trim()
    if (!name) return
    setBusy('project')
    setError('')
    try {
      const data = await deskApi<{ project: AgentProjectView }>('/api/agent-projects', {
        method: 'POST',
        body: JSON.stringify({ name, thesis: projectThesis.trim() || undefined }),
      })
      setProjects((prev) => [data.project, ...prev])
      setProjectName('')
      setProjectThesis('')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const archiveProject = async (project: AgentProjectView) => {
    setBusy(project.id)
    try {
      await deskApi('/api/agent-projects', {
        method: 'DELETE',
        body: JSON.stringify({ id: project.id }),
      })
      setProjects((prev) => prev.filter((item) => item.id !== project.id))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const saveMemory = async () => {
    const key = memoryKey.trim()
    const value = memoryValue.trim()
    if (key.length < 2 || !value) {
      setError('记忆键至少 2 个字，内容不能为空')
      return
    }
    setBusy('memory')
    setError('')
    try {
      const data = await deskApi<{ memory: AgentMemoryView }>('/api/agent-memory', {
        method: 'POST',
        body: JSON.stringify({ scope: memoryScope, key, value }),
      })
      setMemories((prev) => [data.memory, ...prev.filter((item) => item.id !== data.memory.id)])
      setMemoryKey('')
      setMemoryValue('')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const removeMemory = async (memory: AgentMemoryView) => {
    setBusy(memory.id)
    try {
      await deskApi(`/api/agent-memory?id=${encodeURIComponent(memory.id)}`, { method: 'DELETE' })
      setMemories((prev) => prev.filter((item) => item.id !== memory.id))
      setExpandedMemoryId((current) => (current === memory.id ? null : current))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  return (
    <Card className="flex min-h-[360px] flex-col gap-0 overflow-hidden py-0 xl:min-h-0">
      <CardHeader className="relative flex shrink-0 flex-row items-center gap-2 px-4 py-3 after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-border/60 after:content-['']">
        <ShieldCheck className="size-4 text-muted-foreground" />
        <h2 className="text-title-sm font-semibold tracking-tight">研究台</h2>
        <span className="truncate text-caption text-muted-foreground">动作 / 项目 / 记忆</span>
      </CardHeader>
      <CardContent className="min-h-0 p-0 xl:flex-1">
        <Tabs value={tab} onValueChange={(value) => setTab(String(value))} className="h-full gap-0">
          <div className="px-4 py-2.5">
            <TabsList className="w-full">
              {/* 列表按 limit=20 拉取，满 20 时显示 20+，避免把「已截断」说成精确总数 */}
              <TabsTrigger value="actions" className="flex-1">动作·{tabCount(actions.length)}</TabsTrigger>
              <TabsTrigger value="projects" className="flex-1">项目·{tabCount(projects.length)}</TabsTrigger>
              <TabsTrigger value="memory" className="flex-1">记忆·{tabCount(memories.length)}</TabsTrigger>
            </TabsList>
          </div>

          <div className="min-h-0 xl:flex-1 xl:overflow-y-auto">
            {error && (
              <div className="border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-body-sm text-destructive">{error}</div>
            )}
            {loading && (
              <div className="flex items-center gap-2 px-4 py-6 text-body-sm text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />读取研究台
              </div>
            )}

            <TabsContent value="actions" className="p-0">
              {!loading && actions.length === 0 && (
                <EmptyHint>没有待确认动作。研究助手提议的关注、任务、记忆、自选变更与研究笔记更新会先出现在这里，确认后才执行。</EmptyHint>
              )}
              {actions.map((action) => (
                <div key={action.id} className="relative px-4 py-3 after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-border/50 after:content-[''] last:after:hidden">
                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="outline" className="h-5 px-1.5 text-micro">{ACTION_LABEL[action.type]}</Badge>
                    <span className="text-caption text-muted-foreground">
                      {formatShortDate(dateShanghai(action.createdAt))} {formatTime(action.createdAt)}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-body-sm leading-5">{actionSummary(action)}</p>
                  {action.sessionId && <p className="mt-0.5 text-caption text-muted-foreground">由研究助手提出</p>}
                  <div className="mt-2 flex gap-1.5">
                    <Button size="xs" disabled={busy === action.id} onClick={() => void decide(action, 'confirm')}>
                      <Check className="size-3.5" />确认
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy === action.id} onClick={() => void decide(action, 'reject')}>
                      <X className="size-3.5" />忽略
                    </Button>
                  </div>
                </div>
              ))}
            </TabsContent>

            <TabsContent value="projects" className="p-0">
              <div className="space-y-2 bg-muted/20 px-4 py-3">
                <Input
                  value={projectName}
                  onChange={(event) => setProjectName(event.target.value)}
                  placeholder="新研究项目名称"
                  maxLength={100}
                />
                <Textarea
                  value={projectThesis}
                  onChange={(event) => setProjectThesis(event.target.value)}
                  placeholder="一句话论点（可选）"
                  className="min-h-14"
                  maxLength={2000}
                />
                <Button size="xs" disabled={busy === 'project' || !projectName.trim()} onClick={() => void createProject()}>
                  {busy === 'project' ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}新建项目
                </Button>
              </div>
              {!loading && projects.length === 0 && <EmptyHint>还没有研究项目。把行业、个股和证据放进同一个项目，研究助手会带着这组上下文回答。</EmptyHint>}
              {projects.map((project) => (
                <div key={project.id} className="group relative px-4 py-3 after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-border/50 after:content-[''] last:after:hidden">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-body font-semibold tracking-tight">{project.name}</p>
                      {project.thesis && <p className="line-clamp-2 text-body-sm leading-5 text-muted-foreground">{project.thesis}</p>}
                    </div>
                    <Hint content="归档项目">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label="归档项目"
                        disabled={busy === project.id}
                        onClick={() => void archiveProject(project)}
                      >
                        <Archive className="size-3.5" />
                      </Button>
                    </Hint>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {industryDisplayList(project.industries).map((industry) => (
                      <Badge key={industry} variant="secondary" className="h-5 px-1.5 text-micro">{industry}</Badge>
                    ))}
                    {project.symbols.map((symbol) => (
                      <Badge key={symbol} variant="outline" className="h-5 px-1.5 font-mono text-micro">{symbol}</Badge>
                    ))}
                    <span className="text-caption text-muted-foreground">{project.items.length} 条关联</span>
                  </div>
                </div>
              ))}
            </TabsContent>

            <TabsContent value="memory" className="p-0">
              <div className="space-y-2 bg-muted/20 px-4 py-3">
                <div className="flex gap-2">
                  <Select
                    items={SCOPE_ITEMS}
                    value={memoryScope}
                    onValueChange={(value) => setMemoryScope(value as MemoryScope)}
                  >
                    <SelectTrigger className="h-9 w-auto shrink-0 px-2 text-sm" aria-label="记忆范围">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SCOPE_ITEMS.map((item) => (
                        <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    value={memoryKey}
                    onChange={(event) => setMemoryKey(event.target.value)}
                    placeholder="记忆键，如 风险偏好"
                    maxLength={80}
                  />
                </div>
                <Textarea
                  value={memoryValue}
                  onChange={(event) => setMemoryValue(event.target.value)}
                  placeholder="要记住的事实或约束"
                  className="min-h-14"
                  maxLength={2000}
                />
                <Button
                  size="xs"
                  disabled={busy === 'memory' || !memoryKey.trim() || !memoryValue.trim()}
                  onClick={() => void saveMemory()}
                >
                  {busy === 'memory' ? <Loader2 className="size-3.5 animate-spin" /> : <Brain className="size-3.5" />}记住
                </Button>
              </div>
              {!loading && memories.length === 0 && <EmptyHint>还没有长期记忆。研究助手会在后续对话中带上这些偏好与结论。</EmptyHint>}
              {memories.map((memory) => {
                const expanded = expandedMemoryId === memory.id
                return (
                  <div key={memory.id} className="group relative flex items-start gap-2 px-4 py-3 after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-border/50 after:content-[''] last:after:hidden">
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => setExpandedMemoryId(expanded ? null : memory.id)}
                        className="block w-full cursor-pointer rounded-item text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="flex items-center gap-1.5">
                          <Badge variant="outline" className="h-5 px-1.5 text-micro">{SCOPE_LABEL[memory.scope]}</Badge>
                          <span className="truncate text-body-sm font-medium">{memoryTitle(memory)}</span>
                          <span className="ml-auto shrink-0 text-caption tabular-nums text-muted-foreground" title="置信度">{memory.confidence.toFixed(2)}</span>
                          <ChevronDown
                            aria-hidden
                            className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-180')}
                          />
                        </span>
                        <span className={cn('mt-0.5 block text-body-sm leading-5 text-muted-foreground', expanded ? 'whitespace-pre-wrap break-words' : 'line-clamp-2')}>
                          {memory.value}
                        </span>
                        {expanded && (
                          <span className="mt-1.5 block text-caption text-muted-foreground">
                            更新于 {formatShortDate(dateShanghai(memory.updatedAt))} {formatTime(memory.updatedAt)}
                            {memory.sourceSessionId ? ' · 由研究助手记录' : ''}
                          </span>
                        )}
                      </button>
                    </div>
                    <Hint content="删除记忆">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label="删除记忆"
                        disabled={busy === memory.id}
                        onClick={() => void removeMemory(memory)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </Hint>
                  </div>
                )
              })}
            </TabsContent>
          </div>
        </Tabs>
      </CardContent>
    </Card>
  )
}
