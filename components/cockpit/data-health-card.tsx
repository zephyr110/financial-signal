import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowRight, Database, HardDriveDownload, Loader2, RefreshCw, ShieldCheck, ShieldAlert } from 'lucide-react'
import type { PaperDataHealth } from '@/lib/ops/health'
import { formatTimeWithDate, taskStatusLabel } from '@/lib/cockpit/format'
import { TASK_LABEL } from '@/lib/cockpit/task-labels'
import { http, httpErrorMessage } from '@/lib/http/client'
import { sanitizeErrorMessage } from '@/lib/safe-json'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const SKIP_REASON_LABEL: Record<string, string> = {
  REMOTE_DB: '当前连接 Turso 云端，备份由云端托管，本地不执行备份与演练。',
  MEMORY_DB: '当前是内存库，无法备份。',
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right">{children}</span>
    </div>
  )
}

/** 设置 → 数据与存储：调度器心跳、dead-man、备份/演练、快照、任务与对账概览；数据源状态链接到任务中心。 */
export function DataHealthCard({ active }: { active: boolean }) {
  const [data, setData] = useState<PaperDataHealth | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'backup' | 'drill' | ''>('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const json = await http.get<{ data?: PaperDataHealth }>('/api/paper/data-health')
      setData(json.data ?? null)
    } catch (err) {
      setError(httpErrorMessage(err, '数据健康读取失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (active) void load()
  }, [active, load])

  const enqueue = async (kind: 'backup' | 'drill') => {
    setBusy(kind)
    setNotice('')
    setError('')
    try {
      const type = kind === 'backup' ? 'db_backup' : 'db_restore_drill'
      await http.post('/api/cockpit/tasks', { type, params: { reason: 'manual', force: true } })
      setNotice(kind === 'backup' ? '备份任务已加入队列，完成后点刷新查看。' : '恢复演练已加入队列，完成后点刷新查看。')
    } catch (err) {
      setError(httpErrorMessage(err, '任务入队失败'))
    } finally {
      setBusy('')
    }
  }

  const scheduler = data?.scheduler
  const schedulerBadge = !scheduler
    ? null
    : scheduler.status === 'ok'
      ? <Badge className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">正常</Badge>
      : scheduler.status === 'stale'
        ? <Badge variant="destructive">心跳过期</Badge>
        : scheduler.status === 'missing'
          ? <Badge variant="destructive">无心跳</Badge>
          : <Badge variant="secondary">未启用</Badge>

  const backup = data?.backup
  const drill = backup?.lastDrill ?? null
  const deadman = data?.deadman

  return (
    <div className="space-y-3 rounded-control bg-muted p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <HardDriveDownload className="size-4" />
          <h3 className="type-section-title">数据健康与备份</h3>
        </div>
        <Button variant="ghost" size="icon-sm" aria-label="刷新数据健康" onClick={() => void load()} disabled={loading}>
          {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
        </Button>
      </div>

      {error && <p className="text-caption text-destructive">{error}</p>}
      {!data && !error && <p className="text-caption text-muted-foreground">{loading ? '读取中…' : '打开后读取。'}</p>}

      {data && scheduler && (
        <div className="space-y-1.5 rounded-item bg-background/60 p-3">
          <Row label="调度器心跳">
            <span className="inline-flex items-center gap-1.5">
              {schedulerBadge}
              {scheduler.heartbeat
                ? <span className="text-caption text-muted-foreground">{formatTimeWithDate(scheduler.heartbeat.at)}</span>
                : null}
            </span>
          </Row>
          {deadman && (
            <Row label={`当日结算 dead-man（${deadman.deadline}）`}>
              {!deadman.expected
                ? <span className="text-caption text-muted-foreground">非交易日或无运行中的模拟盘</span>
                : deadman.settleStatus === 'succeeded'
                  ? <Badge className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">已完成</Badge>
                  : deadman.overdue
                    ? <Badge variant="destructive">未完成</Badge>
                    : <span className="text-caption text-muted-foreground">待结算</span>}
            </Row>
          )}
        </div>
      )}

      {backup && (
        <div className="space-y-1.5 rounded-item bg-background/60 p-3">
          <Row label="数据库备份">
            {!backup.supported
              ? <span className="text-caption text-muted-foreground">{SKIP_REASON_LABEL[backup.reason || ''] || '不支持本地备份'}</span>
              : backup.latest
                ? (
                  <span className="text-caption">
                    {backup.latest.file} · {formatBytes(backup.latest.bytes)} · sha256 {backup.latest.sha256.slice(0, 10)}…
                  </span>
                )
                : <span className="text-caption text-muted-foreground">还没有备份（每日 18:05 自动生成，保留 {backup.retentionDays} 天）</span>}
          </Row>
          {backup.supported && backup.latest && (
            <p className="text-caption text-muted-foreground">
              生成于 {formatTimeWithDate(backup.latest.createdAt)} · schema v{backup.latest.schemaVersion}
              {backup.latest.redactedSettings.length
                ? ` · 已剔除 ${backup.latest.redactedSettings.length} 项密钥设置`
                : ' · 无密钥设置需剔除'}
            </p>
          )}
          {backup.supported && (
            <Row label="最近恢复演练">
              {drill
                ? (
                  <span className="inline-flex items-center gap-1.5">
                    {drill.ok
                      ? <Badge className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"><ShieldCheck className="size-3" />通过</Badge>
                      : <Badge variant="destructive"><ShieldAlert className="size-3" />未通过</Badge>}
                    <span className="text-caption text-muted-foreground">{formatTimeWithDate(drill.createdAt)}</span>
                  </span>
                )
                : <span className="text-caption text-muted-foreground">尚未演练{backup.drillDue ? ' · 本月待演练' : ''}</span>}
            </Row>
          )}
          {drill && !drill.ok && (
            <ul className="space-y-0.5 text-caption text-destructive">
              {drill.checks.filter((check) => !check.pass).map((check) => (
                <li key={check.name}>{check.label}：{check.detail || '未通过'}</li>
              ))}
            </ul>
          )}
          {drill?.ok && drill.rebuild && (
            <p className="text-caption text-muted-foreground">
              重建核对 {drill.rebuild.accounts} 个账户，无偏差 · 备份 {drill.backup.file}
            </p>
          )}
          {backup.supported && (
            <div className="flex flex-wrap gap-2 pt-1">
              <Button variant="outline" size="sm" onClick={() => void enqueue('backup')} disabled={busy !== ''}>
                {busy === 'backup' ? <Loader2 className="size-3.5 animate-spin" /> : null}
                立即备份
              </Button>
              <Button variant="outline" size="sm" onClick={() => void enqueue('drill')} disabled={busy !== '' || !backup.latest}>
                {busy === 'drill' ? <Loader2 className="size-3.5 animate-spin" /> : null}
                运行恢复演练
              </Button>
            </div>
          )}
          {notice && <p className="text-caption text-muted-foreground">{notice}</p>}
        </div>
      )}

      {data && (
        <div className="space-y-1.5 rounded-item bg-background/60 p-3">
          <Row label="最新行情快照">
            {data.snapshots.latest
              ? (
                <span className="text-caption">
                  {data.snapshots.latest.tradeDate} · 生成于 {formatTimeWithDate(data.snapshots.latest.createdAt)}
                  {data.snapshots.latest.isDemo ? ' · 演示数据' : ''} · 共 {data.snapshots.total} 份
                </span>
              )
              : <span className="text-caption text-muted-foreground">暂无快照</span>}
          </Row>
          <Row label="最新对账">
            {data.reconciliation
              ? (
                <span className="inline-flex items-center gap-1.5">
                  <Badge variant={data.reconciliation.status === 'pass' ? 'secondary' : 'destructive'}>
                    {data.reconciliation.status === 'pass' ? '一致' : data.reconciliation.status === 'missing_price' ? '缺价' : '不一致'}
                  </Badge>
                  <span className="text-caption text-muted-foreground">
                    {data.reconciliation.tradeDate}
                    {data.reconciliation.mismatchCents ? ` · 差 ${(data.reconciliation.mismatchCents / 100).toFixed(2)} 元` : ''}
                  </span>
                </span>
              )
              : <span className="text-caption text-muted-foreground">暂无对账记录</span>}
          </Row>
          <Row label="任务（近 24 小时）">
            <span className="text-caption text-muted-foreground">
              {['succeeded', 'failed', 'running', 'queued', 'canceled']
                .map((status) => `${taskStatusLabel(status)} ${data.tasks.last24h[status] ?? 0}`)
                .join(' · ')}
            </span>
          </Row>
          {data.tasks.recentFailed.length > 0 && (
            <ul className="space-y-0.5 text-caption text-muted-foreground">
              {data.tasks.recentFailed.slice(0, 3).map((task) => {
                const detail = task.errorMessage || task.errorCode
                const line = `${TASK_LABEL[task.type] ?? task.type} ${taskStatusLabel(task.status)}：${detail ? sanitizeErrorMessage(detail) : '无错误信息'}`
                return <li key={task.id} className="truncate" title={line}>{line}</li>
              })}
            </ul>
          )}
        </div>
      )}

      <Link
        className="flex items-center justify-between gap-2 rounded-item bg-background/60 px-3 py-2 text-sm transition-colors hover:text-primary"
        href="/tasks#source-health"
      >
        <span className="flex items-center gap-2">
          <Database className="size-4" aria-hidden="true" />
          数据源状态
        </span>
        <span className="inline-flex items-center gap-1 text-caption text-muted-foreground">
          查看
          <ArrowRight className="size-3" aria-hidden="true" />
        </span>
      </Link>
    </div>
  )
}
