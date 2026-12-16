import { describe, it, expect, beforeEach, vi } from 'vitest'
import handler from '../pages/api/auth/refresh'
import { refreshSession } from '../lib/auth'

vi.mock('../lib/auth', () => ({
  REFRESH_COOKIE: 'fs_refresh',
  refreshSession: vi.fn(),
  sessionCookie: vi.fn((token: string) => `fs_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900`),
  refreshCookie: vi.fn((token: string) => `fs_refresh=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`),
}))

function mockReq(method = 'POST', opts: { cookies?: Record<string, string>; cookieHeader?: string } = {}) {
  const req: any = { method, cookies: opts.cookies }
  if (opts.cookieHeader !== undefined) req.headers = { cookie: opts.cookieHeader }
  return req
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

describe('POST /api/auth/refresh', () => {
  beforeEach(() => {
    vi.mocked(refreshSession).mockReset()
  })

  it('正常轮换 → 200，Set-Cookie 写新 access 与新 refresh', async () => {
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      identity: { username: 'admin', userId: 1 },
    })
    const res = mockRes()
    await handler(mockReq('POST', { cookies: { fs_refresh: 'old-refresh' } }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ ok: true })
    expect(refreshSession).toHaveBeenCalledWith('old-refresh')
    expect(res._headers['Cache-Control']).toBe('no-store')
    expect(res._headers['Set-Cookie']).toEqual([
      'fs_session=new-access; Path=/; HttpOnly; SameSite=Lax; Max-Age=900',
      'fs_refresh=new-refresh; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000',
    ])
  })

  it('宽限命中（不轮换）→ 200，只写新 access cookie', async () => {
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      identity: { username: 'admin', userId: 1 },
    })
    const res = mockRes()
    await handler(mockReq('POST', { cookies: { fs_refresh: 'old-refresh' } }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ ok: true })
    expect(res._headers['Set-Cookie']).toEqual([
      'fs_session=new-access; Path=/; HttpOnly; SameSite=Lax; Max-Age=900',
    ])
  })

  it('refresh 无效/重放 → 401 登录已过期，不清 cookie', async () => {
    vi.mocked(refreshSession).mockResolvedValue({ ok: false, reason: 'reused' })
    const res = mockRes()
    await handler(mockReq('POST', { cookies: { fs_refresh: 'bad-refresh' } }), res)
    expect(res._status).toBe(401)
    expect(res._body).toEqual({ error: '登录已过期' })
    expect(refreshSession).toHaveBeenCalledWith('bad-refresh')
    expect(res._headers['Set-Cookie']).toBeUndefined()
    expect(res._headers['Cache-Control']).toBe('no-store')
  })

  it('缺 refresh cookie → 401，不调用 refreshSession', async () => {
    const res = mockRes()
    await handler(mockReq('POST', { cookies: {} }), res)
    expect(res._status).toBe(401)
    expect(res._body).toEqual({ error: '登录已过期' })
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it('req.cookies 缺失时从 Cookie 头解析 refresh token', async () => {
    vi.mocked(refreshSession).mockResolvedValue({
      ok: true,
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      identity: { username: 'admin', userId: 1 },
    })
    const res = mockRes()
    await handler(mockReq('POST', { cookieHeader: 'theme=dark; fs_refresh=header-refresh' }), res)
    expect(res._status).toBe(200)
    expect(refreshSession).toHaveBeenCalledWith('header-refresh')
  })

  it('非 POST → 405', async () => {
    const res = mockRes()
    await handler(mockReq('GET'), res)
    expect(res._status).toBe(405)
    expect(res._headers.Allow).toEqual(['POST'])
    expect(refreshSession).not.toHaveBeenCalled()
  })
})
