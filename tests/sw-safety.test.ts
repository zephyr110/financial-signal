import fs from 'fs'
import path from 'path'
import vm from 'vm'
import { describe, it, expect } from 'vitest'

/**
 * Service Worker 安全边界：绝不缓存/离线回放私有数据（/api、/_next/data、页面 HTML），
 * 只缓存离线外壳与带 hash 的静态资源；跨源与非 GET 一律放行网络。
 */

const ORIGIN = 'https://app.example'
const swSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8')

class FakeResponse {
  ok: boolean
  body: string
  cloneCalls = 0
  constructor(ok: boolean, body: string) {
    this.ok = ok
    this.body = body
  }
  clone() {
    this.cloneCalls += 1
    return new FakeResponse(this.ok, this.body)
  }
  static error() {
    return new FakeResponse(false, 'network-error')
  }
}

function keyOf(input: any): string {
  return typeof input === 'string' ? input : String(input.url)
}

function makeHarness(fetchImpl: (request: any) => Promise<any>) {
  const listeners: Record<string, (event: any) => void> = {}
  const stores = new Map<string, Map<string, any>>()
  const fetchCalls: any[] = []
  const calls = { skipWaiting: 0, claim: 0, openWindow: 0 }
  const offline = new FakeResponse(true, 'offline-shell')

  function store(name: string) {
    if (!stores.has(name)) stores.set(name, new Map())
    return stores.get(name)!
  }

  const caches = {
    async open(name: string) {
      const s = store(name)
      return {
        async addAll(urls: string[]) {
          for (const url of urls) s.set(url, new FakeResponse(true, `precache:${url}`))
        },
        async put(request: any, response: any) {
          s.set(keyOf(request), response)
        },
        async match(request: any) {
          return s.get(keyOf(request))
        },
      }
    },
    async keys() {
      return [...stores.keys()]
    },
    async delete(name: string) {
      return stores.delete(name)
    },
    async match(request: any) {
      const key = keyOf(request)
      for (const s of stores.values()) {
        if (s.has(key)) return s.get(key)
      }
      return undefined
    },
  }

  const self: any = {
    location: { origin: ORIGIN },
    addEventListener(type: string, fn: (event: any) => void) {
      listeners[type] = fn
    },
    skipWaiting() {
      calls.skipWaiting += 1
      return Promise.resolve()
    },
    clients: {
      claim() {
        calls.claim += 1
        return Promise.resolve()
      },
      async matchAll() {
        return []
      },
      async openWindow() {
        calls.openWindow += 1
      },
    },
  }

  const sandbox = {
    self,
    caches,
    Response: FakeResponse,
    URL,
    console,
    fetch: (request: any) => {
      fetchCalls.push(request)
      return fetchImpl(request)
    },
  }
  vm.runInNewContext(swSource, sandbox, { filename: 'public/sw.js' })

  async function dispatch(type: string, event: any) {
    listeners[type]?.(event)
  }

  async function fetchEvent(request: any) {
    let responded: Promise<any> | null = null
    const waits: Promise<any>[] = []
    const event = {
      request,
      respondWith(p: any) {
        responded = Promise.resolve(p)
      },
      waitUntil(p: any) {
        waits.push(Promise.resolve(p))
      },
    }
    await dispatch('fetch', event)
    return {
      responded: responded !== null,
      response: responded ? await responded : null,
      settle: async () => { await Promise.all(waits) },
    }
  }

  return { stores, fetchCalls, calls, caches, offline, store, dispatch, fetchEvent }
}

function req(
  url: string,
  options: { method?: string; mode?: string; destination?: string } = {},
) {
  return {
    url: url.startsWith('/') ? `${ORIGIN}${url}` : url,
    method: options.method || 'GET',
    mode: options.mode || 'cors',
    destination: options.destination || '',
  }
}

describe('Service Worker 安全边界', () => {
  it('安装时只预缓存公开离线外壳与图标，不碰任何 HTML 路由', async () => {
    const h = makeHarness(async () => new FakeResponse(true, 'ok'))
    const waits: Promise<any>[] = []
    await h.dispatch('install', { waitUntil: (p: any) => waits.push(Promise.resolve(p)) })
    await Promise.all(waits)
    const asset = h.store('afterclose-v4-assets')
    expect([...asset.keys()].sort()).toEqual([
      '/cockpit-192.png',
      '/cockpit-512.png',
      '/logo.png',
      '/manifest.webmanifest',
      '/offline.html',
    ])
    expect(h.calls.skipWaiting).toBe(1)
  })

  it('denylist：非 GET、跨源、/api/、/_next/data/ 与普通页面请求都不被拦截', async () => {
    const h = makeHarness(async () => new FakeResponse(true, 'ok'))
    const denied = [
      req('/api/paper/orders', { method: 'POST' }),
      req('/api/paper/experiments'),
      req('/api/paper/experiments/cockpit'),
      req('/_next/data/build-id/cockpit.json'),
      req('https://cdn.other.example/logo.png', { destination: 'image' }),
      req('/cockpit'),
      req('/analysis?symbol=600000.SH'),
      req('/api/paper/orders', { mode: 'navigate' }),
    ]
    for (const request of denied) {
      const result = await h.fetchEvent(request)
      expect(result.responded, request.url).toBe(false)
    }
    expect(h.fetchCalls).toEqual([])
  })

  it('页面导航只走网络；失败时回落公开离线页，绝不回放缓存页面', async () => {
    let offlineMode = false
    const h = makeHarness(async () => {
      if (offlineMode) throw new Error('offline')
      return new FakeResponse(true, 'private-page-html')
    })
    // 缓存里即使存在同名页面也不能被用作导航回退。
    h.store('afterclose-v4-assets').set('/cockpit', new FakeResponse(true, 'stale-private-html'))
    h.store('afterclose-v4-assets').set('/offline.html', h.offline)

    const online = await h.fetchEvent(req('/cockpit', { mode: 'navigate' }))
    expect(online.responded).toBe(true)
    expect(online.response.body).toBe('private-page-html')

    offlineMode = true
    const offline = await h.fetchEvent(req('/cockpit', { mode: 'navigate' }))
    expect(offline.response.body).toBe('offline-shell')
    const offlinePage = await h.fetchEvent(req('/analysis', { mode: 'navigate' }))
    expect(offlinePage.response.body).toBe('offline-shell')
    expect(offlinePage.response.body).not.toBe('stale-private-html')
  })

  it('/_next/static/ 资源 cache-first：命中不回源，未命中回源并只缓存成功响应', async () => {
    let fail = false
    const h = makeHarness(async (request) => {
      if (fail) throw new Error('offline')
      if (request.url.endsWith('/chunk-ok.js')) return new FakeResponse(true, 'chunk-ok')
      return new FakeResponse(false, 'chunk-404')
    })

    const first = await h.fetchEvent(req('/_next/static/chunks/chunk-ok.js', { destination: 'script' }))
    expect(first.response.body).toBe('chunk-ok')
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.store('afterclose-v4-assets').has(`${ORIGIN}/_next/static/chunks/chunk-ok.js`)).toBe(true)

    const second = await h.fetchEvent(req('/_next/static/chunks/chunk-ok.js', { destination: 'script' }))
    expect(second.response.body).toBe('chunk-ok')
    expect(h.fetchCalls).toHaveLength(1)

    // 失败响应（404）不写入缓存；离线时未命中返回 Response.error()。
    const notFound = await h.fetchEvent(req('/_next/static/chunks/missing.js', { destination: 'script' }))
    expect(notFound.response.ok).toBe(false)
    expect(h.store('afterclose-v4-assets').has(`${ORIGIN}/_next/static/chunks/missing.js`)).toBe(false)

    fail = true
    const offlineMiss = await h.fetchEvent(req('/_next/static/chunks/other.js', { destination: 'script' }))
    expect(offlineMiss.response.body).toBe('network-error')
  })

  it('其余静态资源 stale-while-revalidate：有缓存先回缓存并在后台更新', async () => {
    const h = makeHarness(async () => new FakeResponse(true, 'fresh-icon'))
    h.store('afterclose-v4-assets').set(`${ORIGIN}/cockpit-192.png`, new FakeResponse(true, 'old-icon'))

    const swr = await h.fetchEvent(req('/cockpit-192.png', { destination: 'image' }))
    expect(swr.response.body).toBe('old-icon')
    await swr.settle()
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.store('afterclose-v4-assets').get(`${ORIGIN}/cockpit-192.png`).body).toBe('fresh-icon')

    const uncached = await h.fetchEvent(req('/favicon.ico', { destination: 'image' }))
    expect(uncached.response.body).toBe('fresh-icon')
    expect(h.store('afterclose-v4-assets').has(`${ORIGIN}/favicon.ico`)).toBe(true)
  })

  it('activate 清理旧版本缓存并接管客户端；消息指令可清缓存', async () => {
    const h = makeHarness(async () => new FakeResponse(true, 'ok'))
    h.store('afterclose-v3-assets').set('/old.js', new FakeResponse(true, 'old'))
    h.store('unrelated').set('/x', new FakeResponse(true, 'x'))
    h.store('afterclose-v4-assets').set('/keep.js', new FakeResponse(true, 'keep'))
    const waits: Promise<any>[] = []
    await h.dispatch('activate', { waitUntil: (p: any) => waits.push(Promise.resolve(p)) })
    await Promise.all(waits)
    expect(h.stores.has('afterclose-v3-assets')).toBe(false)
    expect(h.stores.has('unrelated')).toBe(false)
    expect(h.stores.has('afterclose-v4-assets')).toBe(true)
    expect(h.calls.claim).toBe(1)

    const clearWaits: Promise<any>[] = []
    await h.dispatch('message', { data: { type: 'CLEAR_CACHES' }, waitUntil: (p: any) => clearWaits.push(Promise.resolve(p)) })
    await Promise.all(clearWaits)
    expect(h.stores.size).toBe(0)

    await h.dispatch('message', { data: 'SKIP_WAITING' })
    expect(h.calls.skipWaiting).toBe(1)
  })
})
