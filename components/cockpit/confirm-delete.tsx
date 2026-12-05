import { Button } from '@/components/ui/button'

/** 内联二次确认：busy 时锁定按钮，错误留在同一行，避免提示随按钮一起被卸载。 */
export function ConfirmDelete({
  busy,
  error,
  onConfirm,
  onCancel,
  className = 'ck-inline-actions',
}: {
  busy: boolean
  error: string | null
  onConfirm: () => void
  onCancel: () => void
  className?: string
}) {
  return (
    <span className={className}>
      <Button variant="destructive" size="sm" type="button" disabled={busy} onClick={onConfirm}>
        {busy ? '删除中…' : '确认删除'}
      </Button>
      <Button variant="ghost" size="sm" type="button" disabled={busy} onClick={onCancel}>
        取消
      </Button>
      {error && <span className="ck-form-error" role="alert">{error}</span>}
    </span>
  )
}
