import { describe, it, expect, beforeEach, vi } from 'vitest'
import loginHandler from '../pages/api/auth/login'
import logoutHandler from '../pages/api/auth/logout'
import accountHandler from '../pages/api/auth/account'
import { login, logout, changeAccount, getSessionUser } from '../lib/auth'

vi.mock('../lib/auth', () => ({
  SESSION_COOKIE: 'fs_session',
  REFRESH_COOKIE: 'fs_refresh',
  login: vi.fn(),
  logout: vi.fn(),
  changeAccount: vi.fn(),
  getSessionUser: vi.fn(),
  authCookies: vi.fn((tokens: { accessToken: string; refreshToken: string }) => [
    `fs_session=${tokens.accessToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900`,
    `fs_refresh=${tokens.refreshToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
  ]),
  clearAuthCookies: vi.fn(() => [
    'fs_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    'fs_refresh=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
  ]),
}))

function mockReq(method = 'POST', opts: { body?: unknown; cookies?: Record<string, string>; cookieHeader?: string } = {}) {
  const req: any = { method, body: opts.body, cookies: opts.cookies }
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

describe('POST /api/auth/login', () => {
  beforeEach(() => {
    vi.mocked(login).mockReset()
  })

  it('凭据正确 → 200，Set-Cookie 同时写 access 与 refresh', async () => {
    vi.mocked(login).mockResolvedValue({ accessToken: 'acc-1', refreshToken: 'ref-1' })
    const res = mockRes()
    await loginHandler(mockReq('POST', { body: { username: 'admin', password: 'pw' } }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ ok: true })
    expect(login).toHaveBeenCalledWith('admin', 'pw')
    expect(res._headers['Cache-Control']).toBe('no-store')
    expect(res._headers['Set-Cookie']).toEqual([
      'fs_session=acc-1; Path=/; HttpOnly; SameSite=Lax; Max-Age=900',
      'fs_refresh=ref-1; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000',
    ])
  })

  it('凭据错误 → 401，不写 cookie', async () => {
    vi.mocked(login).mockResolvedValue(null)
    const res = mockRes()
    await loginHandler(mockReq('POST', { body: { username: 'admin', password: 'bad' } }), res)
    expect(res._status).toBe(401)
    expect(res._body).toEqual({ error: '账号或密码错误' })
    expect(res._headers['Set-Cookie']).toBeUndefined()
  })

  it('缺用户名/密码 → 400', async () => {
    const res = mockRes()
    await loginHandler(mockReq('POST', { body: { username: 'admin' } }), res)
    expect(res._status).toBe(400)
    expect(login).not.toHaveBeenCalled()
  })

  it('非 POST → 405', async () => {
    const res = mockRes()
    await loginHandler(mockReq('GET'), res)
    expect(res._status).toBe(405)
    expect(res._headers.Allow).toEqual(['POST'])
  })
})

describe('POST /api/auth/logout', () => {
  beforeEach(() => {
    vi.mocked(logout).mockReset()
    vi.mocked(logout).mockResolvedValue(undefined)
  })

  it('清除两个 cookie，并把 access + refresh 都交给 logout 撤销整族会话', async () => {
    const res = mockRes()
    await logoutHandler(mockReq('POST', { cookies: { fs_session: 'acc-1', fs_refresh: 'ref-1' } }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ ok: true })
    expect(logout).toHaveBeenCalledWith({ accessToken: 'acc-1', refreshToken: 'ref-1' })
    expect(res._headers['Cache-Control']).toBe('no-store')
    expect(res._headers['Set-Cookie']).toEqual([
      'fs_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      'fs_refresh=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    ])
  })

  it('req.cookies 缺失时从 Cookie 头解析两个 token', async () => {
    const res = mockRes()
    await logoutHandler(mockReq('POST', { cookieHeader: 'fs_session=acc-h; fs_refresh=ref-h; other=1' }), res)
    expect(res._status).toBe(200)
    expect(logout).toHaveBeenCalledWith({ accessToken: 'acc-h', refreshToken: 'ref-h' })
  })

  it('非 POST → 405', async () => {
    const res = mockRes()
    await logoutHandler(mockReq('GET'), res)
    expect(res._status).toBe(405)
    expect(logout).not.toHaveBeenCalled()
  })
})

describe('POST /api/auth/account', () => {
  beforeEach(() => {
    vi.mocked(getSessionUser).mockReset()
    vi.mocked(changeAccount).mockReset()
  })

  it('修改成功 → 清除 access 与 refresh 两个 cookie', async () => {
    vi.mocked(getSessionUser).mockResolvedValue('admin')
    vi.mocked(changeAccount).mockResolvedValue({ ok: true })
    const res = mockRes()
    await accountHandler(mockReq('POST', {
      cookies: { fs_session: 'acc-1' },
      body: { currentPassword: 'old-pw', password: 'new-pw' },
    }), res)
    expect(res._status).toBe(200)
    expect(res._body).toEqual({ ok: true, sessionRevoked: true, username: 'admin' })
    expect(getSessionUser).toHaveBeenCalledWith('acc-1')
    expect(res._headers['Set-Cookie']).toEqual([
      'fs_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      'fs_refresh=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
    ])
  })

  it('会话失效 → 401', async () => {
    vi.mocked(getSessionUser).mockResolvedValue(null)
    const res = mockRes()
    await accountHandler(mockReq('POST', {
      cookies: { fs_session: 'expired' },
      body: { currentPassword: 'old-pw', password: 'new-pw' },
    }), res)
    expect(res._status).toBe(401)
    expect(changeAccount).not.toHaveBeenCalled()
  })
})
