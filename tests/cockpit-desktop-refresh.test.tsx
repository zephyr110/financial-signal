import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const routerState = vi.hoisted(() => ({
  pathname: '/portfolio',
  asPath: '/portfolio',
  replace: vi.fn(),
}))

vi.mock('next/router', () => ({
  useRouter: () => ({
    pathname: routerState.pathname,
    asPath: routerState.asPath,
    query: {},
    push: vi.fn(),
    replace: routerState.replace,
  }),
}))

import { DesktopRefreshProvider, useDesktopRefresh } from '@/components/cockpit/desktop-refresh'
import { UI_REFRESH_CHANGED_EVENT } from '@/lib/desktop-ui-refresh'

function Probe() {
  const { isDesktop, tick } = useDesktopRefresh()
  return <span data-testid="probe">{`${isDesktop}:${tick}`}</span>
}

function visible(value: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => value,
  })
}

async function flush() {
  await act(async () => {})
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  routerState.pathname = '/portfolio'
  routerState.asPath = '/portfolio'
  routerState.replace.mockClear()
  visible('visible')
  window.desktop = {
    getUiRefresh: vi.fn(async () => ({ ok: true, enabled: true, interval: '30' })),
  }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  delete window.desktop
  // 删除实例上的遮蔽，恢复 jsdom 原型上的 getter
  delete (document as unknown as { visibilityState?: string }).visibilityState
  document.body.innerHTML = ''
})

describe('桌面端全局刷新时钟', () => {
  it('按设置的间隔自增 tick 并原地替换页面', async () => {
    render(
      <DesktopRefreshProvider>
        <Probe />
      </DesktopRefreshProvider>,
    )
    await flush()
    expect(screen.getByTestId('probe').textContent).toBe('true:0')

    await advance(30_000)
    expect(screen.getByTestId('probe').textContent).toBe('true:1')
    expect(routerState.replace).toHaveBeenCalledTimes(1)
    expect(routerState.replace).toHaveBeenCalledWith('/portfolio', undefined, { scroll: false })

    await advance(30_000)
    expect(screen.getByTestId('probe').textContent).toBe('true:2')
  })

  it('桌面壳没有桥时完全不启动（Web 保持原逻辑）', async () => {
    delete window.desktop
    render(
      <DesktopRefreshProvider>
        <Probe />
      </DesktopRefreshProvider>,
    )
    await flush()
    expect(screen.getByTestId('probe').textContent).toBe('false:0')

    await advance(120_000)
    expect(screen.getByTestId('probe').textContent).toBe('false:0')
    expect(routerState.replace).not.toHaveBeenCalled()
  })

  it('输入框聚焦时跳过这一拍，不打断编辑', async () => {
    render(
      <DesktopRefreshProvider>
        <Probe />
      </DesktopRefreshProvider>,
    )
    await flush()

    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()

    await advance(30_000)
    expect(screen.getByTestId('probe').textContent).toBe('true:0')
    expect(routerState.replace).not.toHaveBeenCalled()

    input.blur()
    await advance(30_000)
    expect(screen.getByTestId('probe').textContent).toBe('true:1')
  })

  it('页面不可见时停拍，切回可见立即补一拍', async () => {
    render(
      <DesktopRefreshProvider>
        <Probe />
      </DesktopRefreshProvider>,
    )
    await flush()

    visible('hidden')
    await advance(30_000)
    expect(screen.getByTestId('probe').textContent).toBe('true:0')

    visible('visible')
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(screen.getByTestId('probe').textContent).toBe('true:1')
  })

  it('设置面板暂停后立即停拍', async () => {
    render(
      <DesktopRefreshProvider>
        <Probe />
      </DesktopRefreshProvider>,
    )
    await flush()

    await act(async () => {
      window.dispatchEvent(new CustomEvent(UI_REFRESH_CHANGED_EVENT, {
        detail: { enabled: false, interval: '30' },
      }))
    })
    await advance(90_000)
    expect(screen.getByTestId('probe').textContent).toBe('true:0')
    expect(routerState.replace).not.toHaveBeenCalled()
  })

  it('/desk 只自增 tick 供页面重载，不重跑 GSSP', async () => {
    routerState.pathname = '/desk'
    routerState.asPath = '/desk'
    render(
      <DesktopRefreshProvider>
        <Probe />
      </DesktopRefreshProvider>,
    )
    await flush()

    await advance(30_000)
    expect(screen.getByTestId('probe').textContent).toBe('true:1')
    expect(routerState.replace).not.toHaveBeenCalled()
  })
})
