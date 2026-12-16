import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import handler from '../pages/api/auth/me'
import { getSessionUser, refreshSession } from '../lib/auth'
import { getAuthDb } from '../lib/authDb'

// 只测 handler 分支:getSessionUser / refreshSession 走 db,这里 mock 掉
// (web 分支判定逻辑在 lib/auth 自身测试覆盖)。
// getAuthDb 同样 mock:桌面首启分支要数 app_account,不 mock 会在 process.cwd() 真建 auth.db
vi.mock('../lib/auth', () => ({
  SESSION_COOKIE: 'fs_session',
  REFRESH_COOKIE: 'fs_refresh',
  getSessionUser: vi.fn(),
  refreshSession: vi.fn(),
  sessionCookie: vi.fn((token: string) => `fs_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900`),
  refreshCookie: vi.fn((token: string) => `fs_refresh=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`),
}))
vi.mock('../lib/authDb', () => ({
  getAuthDb: vi.fn(),
}))

/** 桌面首启分支的账号计数:>0 走真实会话校验,=0 返回 setupRequired */
function mockAccountCount(n: number) {
  vi.mocked(getAuthDb).mockResolvedValue({
    execute: vi.fn().mockResolvedValue({ rows: [{ n }] }),
  } as any)
}

function mockReq(method = 'GET', cookies: Record<string, string> = {}) {
  return { method, cookies }
}

function mockRes() {
  const res: any = {
    _status: 200,
    _body: null,
    _headers: {},
    status(code: number) { this._status = code; return this },
    setHeader(name: string, value: any) { this._headers[name] = value; return this },
    json(body: unknown) { this._body = body; return this },
  }
  return res
}

describe('GET /api/auth/me', () => {
  const prevDesktopMode = process.env.DESKTOP_MODE
  beforeEach(() => {
    vi.mocked(getSessionUser).mockReset()
    vi.mocked(refreshSession).mockReset()
    vi.mocked(getAuthDb).mockReset()
    delete process.env.DESKTOP_MODE
  })
  afterEach(() => {
    if (prevDesktopMode === undefined) delete process.env.DESKTOP_MODE
    else process.env.DESKTOP_MODE = prevDesktopMode
  })

  it('web 模式无会话且无 refresh → 401 { authenticated:false }', async () => {
    vi.mocked(getSessionUser).mockResolvedValue(null)
    const res = mockRes()
    await handler(mockReq('GET', { fs_session: 'bad-token' }), res)
    expect(res._status).toBe(401)
    expect(res._body).toEqual({ authenticated: false })
    expect(refreshSession).not.toHaveBeenCalled()
    expect(res._headers['Set-Cookie']).toBeUndefined()
  })

  it('web 模式有效会话 → 200 { authenticated:true, username }', async () => {
    vi.mocked(getSessionUser).mockResolvedValue('admin')
    const res = mockRes()
    await handler(mockReq('GET', { fs_session: 'good-token' }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ authenticated: true, username: 'admin' })
    expect(refreshSession).not.toHaveBeenCalled()
    expect(res._headers['Set-Cookie']).toBeUndefined()
  })

  it('access 失效 + refresh 有效（轮换）→ 200，并写回新 access 与新 refresh cookie', async () => {
    vi.mocked(getSessionUser).mockResolvedValue(null)
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      identity: { username: 'admin', userId: 1 },
    })
    const res = mockRes()
    await handler(mockReq('GET', { fs_session: 'expired', fs_refresh: 'old-refresh' }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ authenticated: true, username: 'admin' })
    expect(refreshSession).toHaveBeenCalledWith('old-refresh')
    expect(res._headers['Set-Cookie']).toEqual([
      'fs_session=new-access; Path=/; HttpOnly; SameSite=Lax; Max-Age=900',
      'fs_refresh=new-refresh; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000',
    ])
    expect(res._headers['Cache-Control']).toBe('no-store')
  })

  it('access 失效 + refresh 在宽限内（不轮换）→ 200，只写回新 access cookie', async () => {
    vi.mocked(getSessionUser).mockResolvedValue(null)
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      identity: { username: 'admin', userId: 1 },
    })
    const res = mockRes()
    await handler(mockReq('GET', { fs_session: 'expired', fs_refresh: 'old-refresh' }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ authenticated: true, username: 'admin' })
    expect(res._headers['Set-Cookie']).toEqual([
      'fs_session=new-access; Path=/; HttpOnly; SameSite=Lax; Max-Age=900',
    ])
  })

  it('access 失效 + refresh 无效 → 401，不写 cookie', async () => {
    vi.mocked(getSessionUser).mockResolvedValue(null)
    vi.mocked(refreshSession).mockResolvedValue({ ok: false, reason: 'reused' })
    const res = mockRes()
    await handler(mockReq('GET', { fs_session: 'expired', fs_refresh: 'bad-refresh' }), res)
    expect(res._status).toBe(401)
    expect(res._body).toEqual({ authenticated: false })
    expect(refreshSession).toHaveBeenCalledWith('bad-refresh')
    expect(res._headers['Set-Cookie']).toBeUndefined()
    expect(res._headers['Cache-Control']).toBe('no-store')
  })

  it('桌面模式已有账号、无会话 → 401(会话校验与 web 一致)', async () => {
    process.env.DESKTOP_MODE = '1'
    mockAccountCount(1)
    vi.mocked(getSessionUser).mockResolvedValue(null)
    const res = mockRes()
    await handler(mockReq('GET'), res)
    expect(res._status).toBe(401)
    expect(res._body).toEqual({ authenticated: false })
  })

  it('桌面首启(auth.db 无账号)→ 200 { setupRequired:true },不查会话', async () => {
    process.env.DESKTOP_MODE = '1'
    mockAccountCount(0)
    const res = mockRes()
    await handler(mockReq('GET'), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ authenticated: false, setupRequired: true, desktop: true })
    expect(getSessionUser).not.toHaveBeenCalled()
  })

  it('桌面模式有效会话 → 200 { authenticated:true, username }', async () => {
    process.env.DESKTOP_MODE = '1'
    mockAccountCount(1)
    vi.mocked(getSessionUser).mockResolvedValue('admin')
    const res = mockRes()
    await handler(mockReq('GET', { fs_session: 'good-token' }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ authenticated: true, username: 'admin' })
  })

  it('非 GET → 405', async () => {
    const res = mockRes()
    await handler(mockReq('POST'), res)
    expect(res._status).toBe(405)
    expect(res._headers.Allow).toEqual(['GET'])
  })
})
