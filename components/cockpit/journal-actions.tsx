import { useState } from 'react'
import { useRouter } from 'next/router'
import type { JournalEntry } from '@/lib/cockpit/types'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { http, httpErrorMessage } from '@/lib/http/client'

export function JournalEntryActions({ entry }: { entry: JournalEntry }) {
  const router = useRouter()
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState(entry.outcomeNote || '')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (entry.reason.startsWith('【示例】')) {
    return <span className="ck-inline-meta">示例日志只读</span>
  }

  async function saveNote() {
    setBusy(true)
    setError(null)
    try {
      await http.patch(
        '/api/cockpit/journal',
        { id: entry.id, outcomeNote: note.trim() },
        { fallbackMessage: '保存复盘失败。' },
      )
      setEditing(false)
      // 用 asPath 刷新本页数据：保留 ?edit=，且 key 不变不会重挂载清空论点草稿。
      await router.replace(router.asPath)
    } catch (error) {
      setError(httpErrorMessage(error, '网络连接失败，未保存复盘。'))
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    setBusy(true)
    setError(null)
    try {
      await http.delete('/api/cockpit/journal', {
        query: { id: entry.id },
        fallbackMessage: '删除记录失败。',
      })
      await router.replace(router.asPath)
    } catch (error) {
      // 保持确认态，否则错误提示会随按钮一起被卸载。
      setError(httpErrorMessage(error, '网络连接失败，未删除。'))
    } finally {
      setBusy(false)
    }
  }

  if (editing) {
    return (
      <div className="mt-2 space-y-2">
        <Textarea
          className="min-h-16 text-base md:text-sm"
          value={note}
          maxLength={500}
          placeholder="补记结果：决定兑现了吗？当时漏看了什么？留空则清除复盘备注。"
          aria-label="复盘备注"
          onChange={(event) => setNote(event.target.value)}
        />
        <span className="ck-inline-actions">
          <Button size="sm" type="button" disabled={busy} onClick={() => void saveNote()}>
            {busy ? '保存中…' : '保存复盘'}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            disabled={busy}
            onClick={() => {
              setEditing(false)
              setError(null)
            }}
          >
            取消
          </Button>
        </span>
        {error && <span className="ck-form-error" role="alert">{error}</span>}
      </div>
    )
  }

  if (confirming) {
    return (
      <span className="ck-inline-actions">
        <Button variant="destructive" size="sm" type="button" disabled={busy} onClick={() => void remove()}>
          {busy ? '删除中…' : '确认删除'}
        </Button>
        <Button variant="ghost" size="sm" type="button" disabled={busy} onClick={() => setConfirming(false)}>
          取消
        </Button>
        {error && <span className="ck-form-error" role="alert">{error}</span>}
      </span>
    )
  }

  return (
    <span className="ck-inline-actions">
      <Button variant="ghost" size="sm" type="button" onClick={() => setEditing(true)}>
        {entry.outcomeNote ? '修改复盘' : '补记复盘'}
      </Button>
      <Button variant="ghost" size="sm" type="button" onClick={() => setConfirming(true)}>
        删除
      </Button>
    </span>
  )
}
