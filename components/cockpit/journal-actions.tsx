import { useState } from 'react'
import { useRouter } from 'next/router'
import type { JournalEntry } from '@/lib/cockpit/types'
import { DEMO_JOURNAL_PREFIX } from '@/lib/cockpit/demo-markers'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { http, httpErrorMessage } from '@/lib/http/client'
import { ConfirmDelete } from './confirm-delete'

export function JournalEntryActions({ entry }: { entry: JournalEntry }) {
  const router = useRouter()
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState(entry.outcomeNote || '')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (entry.reason.startsWith(DEMO_JOURNAL_PREFIX)) {
    return <span className="ck-inline-meta">示例日志只读</span>
  }

  async function saveNote() {
    setBusy(true)
    setError(null)
    let saved = false
    try {
      await http.patch(
        '/api/cockpit/journal',
        { id: entry.id, outcomeNote: note.trim() },
        { fallbackMessage: '保存复盘失败。' },
      )
      saved = true
      setEditing(false)
      // 用 asPath 刷新本页数据：保留 ?edit=，且 key 不变不会重挂载清空论点草稿。
      await router.replace(router.asPath, undefined, { scroll: false })
    } catch (error) {
      // 写入成功后的刷新失败必须与写入失败分开报，否则会误说「未保存」。
      setError(saved
        ? '复盘已保存，但页面刷新失败；手动刷新即可看到最新内容。'
        : httpErrorMessage(error, '网络连接失败，未保存复盘。'))
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    setBusy(true)
    setError(null)
    let removed = false
    try {
      await http.delete('/api/cockpit/journal', {
        query: { id: entry.id },
        fallbackMessage: '删除记录失败。',
      })
      removed = true
      setConfirming(false)
      await router.replace(router.asPath, undefined, { scroll: false })
    } catch (error) {
      // 保持确认态，否则错误提示会随按钮一起被卸载。
      setError(removed
        ? '记录已删除，但页面刷新失败；手动刷新页面即可移除这条记录。'
        : httpErrorMessage(error, '网络连接失败，未删除。'))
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

  return (
    <span className="ck-inline-actions">
      <Button variant="ghost" size="sm" type="button" onClick={() => setEditing(true)}>
        {entry.outcomeNote ? '修改复盘' : '补记复盘'}
      </Button>
      <Button variant="ghost" size="sm" type="button" onClick={() => setConfirming(true)}>
        删除
      </Button>
      {error && <span className="ck-form-error" role="alert">{error}</span>}
    </span>
  )
}
