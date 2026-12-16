import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import proxy from '../proxy'
import { getSessionIdentity, refreshSession } from '../lib/auth'

vi.mock('../lib/auth', () => ({
  SESSION_COOKIE: 'fs_session',
  REFRESH_COOKIE: 'fs_refresh',
  ACCESS_TOKEN_TTL_MS: 15 * 60 * 1000,
  REFRESH_TOKEN_TTL_MS: 30 * 24 * 60 * 60 * 1000,
  getSessionIdentity: vi.fn(),
  refreshSession: vi.fn(),
}))

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-test-'))
  vi.stubEnv('DESKTOP_MODE', '1')
  vi.stubEnv('NEWS_DB_PATH', path.join(dir, 'news_archive.db'))
  vi.stubEnv('DB_CONFIG_PATH', path.join(dir, 'db-config.json'))
  vi.mocked(getSessionIdentity).mockReset()
  vi.mocked(getSessionIdentity).mockResolvedValue(null)
  vi.mocked(refreshSession).mockReset()
  vi.mocked(refreshSession).mockResolvedValue({ ok: false, reason: 'invalid' })
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

function request(pathname: string, opts: { cookie?: string; method?: string } = {}) {
  const headers = new Headers()
  if (opts.cookie) headers.set('cookie', opts.cookie)
  return new NextRequest(`http://127.0.0.1:3010${pathname}`, { headers, method: opts.method })
}

function setCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] }
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie()
  const raw = res.headers.get('set-cookie')
  return raw ? [raw] : []
}

describe('proxy 登录门卫', () => {
  it('调度器探测端点免会话（路由自身校验 DESKTOP_MODE + 本机 Origin）', async () => {
    const res = await proxy(request('/api/desktop/runtime'))
    expect(res.status).toBe(200)
    expect(getSessionIdentity).not.toHaveBeenCalled()
  })

  it('本地库尚未创建时放行首页（桌面首启欢迎页）', async () => {
    const res = await proxy(request('/'))
    expect(res.status).toBe(200)
  })

  it('已配置 Turso 时首启放行不生效（远端库本就没有本地文件）', async () => {
    fs.writeFileSync(
      path.join(dir, 'db-config.json'),
      JSON.stringify({ backend: 'turso', tursoUrl: 'libsql://db.turso.io' }),
    )
    const res = await proxy(request('/'))
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toContain('/login?next=%2F')
  })

  it('认证入口 API 公开放行；/api/auth/account 受保护', async () => {
    for (const p of ['/api/auth/login', '/api/auth/logout', '/api/auth/me', '/api/auth/refresh', '/api/auth/setup']) {
      const res = await proxy(request(p, { method: 'POST' }))
      expect(res.status, p).toBe(200)
    }
    expect(getSessionIdentity).not.toHaveBeenCalled()
    expect(refreshSession).not.toHaveBeenCalled()

    const account = await proxy(request('/api/auth/account', { method: 'POST' }))
    expect(account.status).toBe(401)
    expect(await account.json()).toEqual({ error: '未登录' })
  })

  it('无 cookie 访问受保护 API → 401 未登录；页面 → 307 到登录页', async () => {
    const api = await proxy(request('/api/settings'))
    expect(api.status).toBe(401)
    expect(await api.json()).toEqual({ error: '未登录' })
    expect(getSessionIdentity).not.toHaveBeenCalled()

    const page = await proxy(request('/dashboard?tab=1'))
    expect(page.status).toBe(307)
    expect(page.headers.get('location')).toContain('/login?next=%2Fdashboard%3Ftab%3D1')
    expect(setCookies(page)).toHaveLength(0)
  })

  it('有效 access → 放行，不刷新、不写 cookie', async () => {
    vi.mocked(getSessionIdentity).mockResolvedValue({ username: 'admin', userId: 1 })
    const res = await proxy(request('/api/settings', { cookie: 'fs_session=good-access' }))
    expect(res.status).toBe(200)
    expect(getSessionIdentity).toHaveBeenCalledWith('good-access')
    expect(refreshSession).not.toHaveBeenCalled()
    expect(setCookies(res)).toHaveLength(0)
  })

  it('access 失效 + refresh 有效（轮换）→ 透明续期，同时转发新 cookie 给 handler 并下发 Set-Cookie', async () => {
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      identity: { username: 'admin', userId: 1 },
    })
    const res = await proxy(request('/api/settings', {
      cookie: 'fs_session=old-access; fs_refresh=old-refresh; theme=dark',
    }))
    expect(res.status).toBe(200)
    expect(getSessionIdentity).toHaveBeenCalledWith('old-access')
    expect(refreshSession).toHaveBeenCalledWith('old-refresh')
    // 路由处理器看到的是新 access / 新 refresh，其余 cookie 原样保留
    expect(res.headers.get('x-middleware-request-cookie')).toBe(
      'fs_session=new-access; fs_refresh=new-refresh; theme=dark',
    )
    // 浏览器收到两个新 cookie
    expect(res.cookies.get('fs_session')?.value).toBe('new-access')
    expect(res.cookies.get('fs_refresh')?.value).toBe('new-refresh')
    const cookies = setCookies(res)
    expect(cookies).toHaveLength(2)
    expect(cookies.some((c) => c.startsWith('fs_session=new-access') && c.includes('Max-Age=900'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('fs_refresh=new-refresh') && c.includes('Max-Age=2592000'))).toBe(true)
  })

  it('access 失效 + refresh 宽限命中（不轮换）→ 只下发新 access，转发请求保留旧 refresh', async () => {
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      identity: { username: 'admin', userId: 1 },
    })
    const res = await proxy(request('/api/settings', {
      cookie: 'fs_session=old-access; fs_refresh=old-refresh; theme=dark',
    }))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-middleware-request-cookie')).toBe(
      'fs_session=new-access; fs_refresh=old-refresh; theme=dark',
    )
    expect(res.cookies.get('fs_session')?.value).toBe('new-access')
    expect(res.cookies.get('fs_refresh')).toBeUndefined()
    expect(setCookies(res)).toHaveLength(1)
  })

  it('只有 refresh cookie 且有效 → 透明续期并把新 access 追加进转发请求', async () => {
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      identity: { username: 'admin', userId: 1 },
    })
    const res = await proxy(request('/api/settings', { cookie: 'fs_refresh=old-refresh' }))
    expect(res.status).toBe(200)
    expect(getSessionIdentity).not.toHaveBeenCalled()
    expect(refreshSession).toHaveBeenCalledWith('old-refresh')
    const forwarded = res.headers.get('x-middleware-request-cookie') || ''
    expect(forwarded).toContain('fs_session=new-access')
    expect(forwarded).toContain('fs_refresh=new-refresh')
    expect(forwarded.match(/fs_session=/g)).toHaveLength(1)
    expect(res.cookies.get('fs_session')?.value).toBe('new-access')
    expect(res.cookies.get('fs_refresh')?.value).toBe('new-refresh')
  })

  it('refresh 失败 → API 401 登录已过期 / 页面 307，不清 cookie', async () => {
    vi.mocked(refreshSession).mockResolvedValue({ ok: false, reason: 'reused' })
    const cookie = 'fs_session=old-access; fs_refresh=bad-refresh'

    const api = await proxy(request('/api/settings', { cookie }))
    expect(api.status).toBe(401)
    expect(await api.json()).toEqual({ error: '登录已过期' })
    expect(refreshSession).toHaveBeenCalledWith('bad-refresh')
    expect(setCookies(api)).toHaveLength(0)

    const page = await proxy(request('/dashboard', { cookie }))
    expect(page.status).toBe(307)
    expect(page.headers.get('location')).toContain('/login?next=%2Fdashboard')
    expect(setCookies(page)).toHaveLength(0)
  })

  it('/api/auth/account 带有效 access 时放行并传回新续期 cookie', async () => {
    // access 有效 → 直接放行
    vi.mocked(getSessionIdentity).mockResolvedValue({ username: 'admin', userId: 1 })
    const ok = await proxy(request('/api/auth/account', { method: 'POST', cookie: 'fs_session=good-access' }))
    expect(ok.status).toBe(200)
    expect(getSessionIdentity).toHaveBeenCalledWith('good-access')

    // access 过期 → proxy 先续期，account handler 拿到新 access
    vi.mocked(getSessionIdentity).mockResolvedValue(null)
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      identity: { username: 'admin', userId: 1 },
    })
    const refreshed = await proxy(request('/api/auth/account', {
      method: 'POST',
      cookie: 'fs_session=expired; fs_refresh=old-refresh',
    }))
    expect(refreshed.status).toBe(200)
    expect(refreshed.headers.get('x-middleware-request-cookie')).toBe(
      'fs_session=new-access; fs_refresh=new-refresh',
    )
    expect(refreshed.cookies.get('fs_session')?.value).toBe('new-access')
  })

  it('会话检查异常 → API 503，页面保守放行', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(getSessionIdentity).mockRejectedValue(new Error('db down'))
    const api = await proxy(request('/api/settings', { cookie: 'fs_session=access' }))
    expect(api.status).toBe(503)
    expect(await api.json()).toEqual({ error: '服务暂时不可用' })

    const page = await proxy(request('/dashboard', { cookie: 'fs_session=access' }))
    expect(page.status).toBe(200)
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
})
