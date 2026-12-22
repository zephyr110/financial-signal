import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const replace = vi.fn()

vi.mock('next/router', () => ({
  useRouter: () => ({ asPath: '/today', pathname: '/today', push: vi.fn(), replace }),
}))

vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn(), resolvedTheme: 'light' }),
}))

const { default: SettingsDialog } = await import('@/components/settings-dialog')

function json(data: unknown) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function renderDialog() {
  vi.stubGlobal('fetch', vi.fn(async () => json({})))
  window.desktop = {
    getScheduler: vi.fn(async () => ({ ok: true, enabled: true, intervalMs: 30 * 60000 })),
    getUiRefresh: vi.fn(async () => ({ ok: true, enabled: true, interval: 'auto' })),
  } as unknown as Window['desktop']
  render(
    <SettingsDialog
      open
      onOpenChange={vi.fn()}
      username="zephyr"
      onAccountChanged={vi.fn()}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: '自动刷新' }))
  await waitFor(() => {
    expect(screen.getByRole('combobox', { name: '检查间隔' })).toBeEnabled()
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  delete window.desktop
  replace.mockReset()
})

describe('SettingsDialog', () => {
  it('左栏标题与导航留白，右栏顶部为关闭按钮让出空间', async () => {
    await renderDialog()

    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('[data-slot="dialog-header"]')).toHaveClass('mb-3')
    expect(dialog.querySelector('[class~="sm:pt-14"]')).not.toBeNull()
  })

  it('右栏加宽到 4xl 且保留窄窗口边距，面板格子可收缩不产生横向滚动', async () => {
    await renderDialog()

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveClass('sm:max-w-[min(56rem,calc(100%-2rem))]')
    expect(dialog.querySelector('[class~="overflow-x-hidden"][class~="overflow-y-auto"]')).not.toBeNull()
    const sections = dialog.querySelectorAll('section')
    expect(sections.length).toBeGreaterThan(0)
    sections.forEach((section) => expect(section).toHaveClass('min-w-0'))
  })

  it('刷新间隔使用共享 Select：从触发器下方展开，不再用原生 select', async () => {
    await renderDialog()

    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('select')).toBeNull()

    const trigger = screen.getByRole('combobox', { name: '检查间隔' })
    expect(trigger).toHaveTextContent('30 分钟')

    fireEvent.click(trigger)
    await screen.findByRole('listbox')

    const positioner = document.querySelector('[data-slot="select-positioner"]')
    expect(positioner).not.toBeNull()
    expect(positioner).not.toHaveAttribute('data-side', 'none')

    const option = screen.getByRole('option', { name: '60 分钟' })
    fireEvent.pointerDown(option)
    fireEvent.click(option)
    await waitFor(() => {
      expect(trigger).toHaveTextContent('60 分钟')
    })
  })
})
