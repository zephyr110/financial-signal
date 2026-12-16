import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { hashToken } from '../lib/auth'

/**
 * 双 token 认证测试：
 *  - access token：HS256 JWT（15 分钟），声明 sub/sid/typ/jti/iat/exp，签名密钥持久化
 *  - refresh token：43 字符 base64url 随机串（30 天），库中只存 SHA-256 哈希
 *  - 轮换：旧 refresh 标 used_at，新 refresh 生效，会话过期时间顺延
 *  - 宽限：10 秒内重放旧 refresh 只换 access、不轮换；超宽限视为重放并撤销整族会话
 *  - 吊销：logout / changeAccount 后旧 access 与 refresh 均失效
 * 每个用例独立 DB 文件 + vi.resetModules 重载 lib/db、lib/auth。
 * 隔离:显式删除 Turso / AUTH_DB_PATH / DESKTOP_MODE / AUTH_TOKEN_SECRET 环境变量。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-session-test-'))

async function loadAuth(file: string) {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  delete process.env.AUTH_DB_PATH
  delete process.env.DESKTOP_MODE
  delete process.env.AUTH_TOKEN_SECRET
  process.env.NEWS_DB_PATH = file
  vi.resetModules()
  const dbMod = await import('../lib/db')
  const authMod = await import('../lib/auth')
  return { dbMod, authMod }
}

function decodeJwt(token: string) {
  const [headerPart, payloadPart] = token.split('.')
  return {
    header: JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')),
  }
}

describe('双 token 会话认证', () => {
  beforeEach(() => {
    // 固定种子密码:避免随机初始密码(会 console.warn)与不可控
    process.env.ADMIN_INITIAL_PASSWORD = 'seed-pass-123'
  })
  afterEach(() => {
    delete process.env.ADMIN_INITIAL_PASSWORD
    delete process.env.NEWS_DB_PATH
    delete process.env.AUTH_TOKEN_SECRET
  })
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('login 签发 JWT access + 43 位 refresh，DB 只存 refresh 哈希并关联会话', async () => {
    const file = path.join(dir, 't1.db')
    const { dbMod, authMod } = await loadAuth(file)
    const db = await dbMod.getDb()

    const tokens = await authMod.login('admin', 'seed-pass-123')
    expect(tokens).not.toBeNull()
    const { header, payload } = decodeJwt(tokens!.accessToken)
    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' })
    expect(tokens!.accessToken.split('.')).toHaveLength(3)
    expect(payload.sub).toBe('1')
    expect(payload.typ).toBe('access')
    expect(payload.sid).toMatch(/^[0-9a-f]{32}$/)
    expect(payload.jti).toMatch(/^[0-9a-f]{24}$/)
    expect(typeof payload.iat).toBe('number')
    expect(payload.exp - payload.iat).toBe(900)
    expect(tokens!.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(tokens!.refreshToken).not.toContain('.')

    const sessions = await db.execute({ sql: 'SELECT id, user_id, expires_at FROM app_auth_session', args: [] })
    expect(sessions.rows).toHaveLength(1)
    expect(String(sessions.rows[0].id)).toBe(payload.sid)
    expect(String(sessions.rows[0].user_id)).toBe('1')
    const sessionExpires = new Date(String(sessions.rows[0].expires_at)).getTime()
    expect(sessionExpires).toBeGreaterThan(Date.now() + 30 * 24 * 3600 * 1000 - 60_000)
    expect(sessionExpires).toBeLessThanOrEqual(Date.now() + 30 * 24 * 3600 * 1000 + 60_000)

    const refreshes = await db.execute({ sql: 'SELECT token_hash, session_id, used_at FROM app_refresh_token', args: [] })
    expect(refreshes.rows).toHaveLength(1)
    expect(String(refreshes.rows[0].token_hash)).toBe(hashToken(tokens!.refreshToken))
    expect(String(refreshes.rows[0].token_hash)).not.toBe(tokens!.refreshToken) // 明文不得落库
    expect(String(refreshes.rows[0].session_id)).toBe(payload.sid)
    expect(refreshes.rows[0].used_at).toBeNull()

    // 旧单 token 表不再写入
    const legacy = await db.execute({ sql: 'SELECT COUNT(*) as n FROM app_session', args: [] })
    expect(Number(legacy.rows[0].n)).toBe(0)
    // 签名密钥持久化在 app_auth_config
    const cfg = await db.execute({ sql: 'SELECT value FROM app_auth_config WHERE key = ?', args: ['access_token_secret'] })
    expect(String(cfg.rows[0]?.value || '')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('getSessionUser 只接受有效 access；错误/篡改/refresh 当 access 均拒绝；logout 整族撤销', async () => {
    const file = path.join(dir, 't2.db')
    const { authMod } = await loadAuth(file)

    const tokens = (await authMod.login('admin', 'seed-pass-123'))!
    expect(await authMod.getSessionUser(tokens.accessToken)).toBe('admin')
    expect(await authMod.getSessionIdentity(tokens.accessToken)).toEqual({ username: 'admin', userId: 1 })

    expect(await authMod.getSessionUser('ffff'.padEnd(64, 'f'))).toBeNull()
    expect(await authMod.getSessionUser(null)).toBeNull()
    expect(await authMod.getSessionUser(tokens.refreshToken)).toBeNull()
    const [h, , s] = tokens.accessToken.split('.')
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...decodeJwt(tokens.accessToken).payload, sub: '2' }),
    ).toString('base64url')
    expect(await authMod.getSessionUser(`${h}.${tamperedPayload}.${s}`)).toBeNull()
    expect(await authMod.getSessionUser(`${tokens.accessToken}x`)).toBeNull()

    await authMod.logout({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken })
    expect(await authMod.getSessionUser(tokens.accessToken)).toBeNull()
    expect(await authMod.refreshSession(tokens.refreshToken)).toEqual({ ok: false, reason: 'invalid' })
  })

  it('logout 可仅凭过期的 access 或仅凭 refresh 撤销整族会话', async () => {
    const file = path.join(dir, 't3.db')
    const { authMod } = await loadAuth(file)

    const a = (await authMod.login('admin', 'seed-pass-123'))!
    const { payload } = decodeJwt(a.accessToken)
    const expiredAccess = await authMod.signAccessToken(1, payload.sid, {
      nowMs: Date.now() - authMod.ACCESS_TOKEN_TTL_MS - 60_000,
    })
    expect(await authMod.getSessionUser(expiredAccess)).toBeNull()
    await authMod.logout({ accessToken: expiredAccess })
    expect(await authMod.getSessionUser(a.accessToken)).toBeNull()
    expect((await authMod.refreshSession(a.refreshToken)).ok).toBe(false)

    const b = (await authMod.login('admin', 'seed-pass-123'))!
    await authMod.logout({ refreshToken: b.refreshToken })
    expect(await authMod.getSessionUser(b.accessToken)).toBeNull()
    expect((await authMod.refreshSession(b.refreshToken)).ok).toBe(false)

    // 无可识别凭据时不报错
    await expect(authMod.logout(null)).resolves.toBeUndefined()
    await expect(authMod.logout({ accessToken: 'bad', refreshToken: null })).resolves.toBeUndefined()
  })

  it('changeAccount 改密后旧 access/refresh 均失效；旧密码失败新密码可登录', async () => {
    const file = path.join(dir, 't4.db')
    const { authMod } = await loadAuth(file)

    const oldTokens = (await authMod.login('admin', 'seed-pass-123'))!
    expect(await authMod.getSessionUser(oldTokens.accessToken)).toBe('admin')

    const res = await authMod.changeAccount({
      currentPassword: 'seed-pass-123',
      password: 'new-pass-456',
    })
    expect(res.ok).toBe(true)

    expect(await authMod.getSessionUser(oldTokens.accessToken)).toBeNull()
    expect((await authMod.refreshSession(oldTokens.refreshToken)).ok).toBe(false)
    expect(await authMod.login('admin', 'seed-pass-123')).toBeNull()
    const newTokens = await authMod.login('admin', 'new-pass-456')
    expect(newTokens).not.toBeNull()
    expect(await authMod.getSessionUser(newTokens!.accessToken)).toBe('admin')
    expect((await authMod.refreshSession(newTokens!.refreshToken)).ok).toBe(true)
  })

  it('仅改登录名同样吊销旧会话', async () => {
    const file = path.join(dir, 't5.db')
    const { authMod } = await loadAuth(file)

    const tokens = (await authMod.login('admin', 'seed-pass-123'))!

    const res = await authMod.changeAccount({ currentPassword: 'seed-pass-123', username: 'new-admin' })
    expect(res.ok).toBe(true)
    expect(await authMod.getSessionUser(tokens.accessToken)).toBeNull()
    expect((await authMod.refreshSession(tokens.refreshToken)).ok).toBe(false)

    const newTokens = await authMod.login('new-admin', 'seed-pass-123')
    expect(newTokens).not.toBeNull()
    expect(await authMod.getSessionUser(newTokens!.accessToken)).toBe('new-admin')
  })

  it('refresh 正常轮换：旧 refresh 标 used_at、新 refresh 生效、会话过期时间顺延', async () => {
    const file = path.join(dir, 't6.db')
    const { dbMod, authMod } = await loadAuth(file)
    const db = await dbMod.getDb()

    const tokens = (await authMod.login('admin', 'seed-pass-123'))!
    const before = await db.execute({
      sql: 'SELECT expires_at FROM app_auth_session WHERE id = ?',
      args: [decodeJwt(tokens.accessToken).payload.sid],
    })
    const beforeExpires = new Date(String(before.rows[0].expires_at)).getTime()

    const first = await authMod.refreshSession(tokens.refreshToken, { nowMs: Date.now() + 60_000 })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('refresh failed')
    expect(first.refreshToken).toBeTruthy()
    expect(first.refreshToken).not.toBe(tokens.refreshToken)
    expect(first.accessToken).not.toBe(tokens.accessToken)
    expect(first.identity).toEqual({ username: 'admin', userId: 1 })
    expect(await authMod.getSessionUser(first.accessToken)).toBe('admin')

    const oldRow = await db.execute({
      sql: 'SELECT used_at FROM app_refresh_token WHERE token_hash = ?',
      args: [hashToken(tokens.refreshToken)],
    })
    expect(oldRow.rows[0].used_at).not.toBeNull()
    const newRow = await db.execute({
      sql: 'SELECT used_at FROM app_refresh_token WHERE token_hash = ?',
      args: [hashToken(first.refreshToken!)],
    })
    expect(newRow.rows[0].used_at).toBeNull()

    const after = await db.execute({
      sql: 'SELECT expires_at FROM app_auth_session WHERE id = ?',
      args: [decodeJwt(tokens.accessToken).payload.sid],
    })
    expect(new Date(String(after.rows[0].expires_at)).getTime()).toBeGreaterThan(beforeExpires)

    const second = await authMod.refreshSession(first.refreshToken!)
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error('second refresh failed')
    expect(second.refreshToken).not.toBe(first.refreshToken)
    expect(await authMod.getSessionUser(second.accessToken)).toBe('admin')
  })

  it('10 秒并发宽限：旧 refresh 重放只换 access 不轮换；超宽限视为重放并撤销整族', async () => {
    const file = path.join(dir, 't7.db')
    const { dbMod, authMod } = await loadAuth(file)
    const db = await dbMod.getDb()

    const tokens = (await authMod.login('admin', 'seed-pass-123'))!
    const first = await authMod.refreshSession(tokens.refreshToken)
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('refresh failed')

    // 宽限内重放：只发新 access，不返回新 refresh，也不覆盖 first 的新 refresh
    const grace = await authMod.refreshSession(tokens.refreshToken)
    expect(grace.ok).toBe(true)
    if (!grace.ok) throw new Error('grace refresh failed')
    expect(grace.refreshToken).toBeUndefined()
    expect(grace.accessToken).not.toBe(first.accessToken)
    expect(await authMod.getSessionUser(grace.accessToken)).toBe('admin')

    const rows = await db.execute({ sql: 'SELECT token_hash, used_at FROM app_refresh_token', args: [] })
    expect(rows.rows).toHaveLength(2)
    const newRow = rows.rows.find((r) => String(r.token_hash) === hashToken(first.refreshToken!))
    expect(newRow).toBeTruthy()
    expect(newRow!.used_at).toBeNull()

    // 超过宽限仍使用旧 refresh → 重放，撤销整个会话
    const reused = await authMod.refreshSession(tokens.refreshToken, {
      nowMs: Date.now() + authMod.REFRESH_REUSE_GRACE_MS + 2000,
    })
    expect(reused).toEqual({ ok: false, reason: 'reused' })
    expect(await authMod.getSessionUser(first.accessToken)).toBeNull()
    expect(await authMod.refreshSession(first.refreshToken!)).toEqual({ ok: false, reason: 'invalid' })
    const sessions = await db.execute({ sql: 'SELECT COUNT(*) as n FROM app_auth_session', args: [] })
    expect(Number(sessions.rows[0].n)).toBe(0)
    const refreshes = await db.execute({ sql: 'SELECT COUNT(*) as n FROM app_refresh_token', args: [] })
    expect(Number(refreshes.rows[0].n)).toBe(0)

    // 未知 / 缺失 refresh 直接 invalid
    expect(await authMod.refreshSession('unknown-refresh-token')).toEqual({ ok: false, reason: 'invalid' })
    expect(await authMod.refreshSession(null)).toEqual({ ok: false, reason: 'invalid' })
  })

  it('过期 access 被拒但 refresh 仍可用；过期 refresh 被拒且不误撤销会话', async () => {
    const file = path.join(dir, 't8.db')
    const { authMod } = await loadAuth(file)

    const tokens = (await authMod.login('admin', 'seed-pass-123'))!
    const { payload } = decodeJwt(tokens.accessToken)
    const expiredAccess = await authMod.signAccessToken(1, payload.sid, {
      nowMs: Date.now() - authMod.ACCESS_TOKEN_TTL_MS - 60_000,
    })
    expect(await authMod.verifyAccessToken(expiredAccess)).toBeNull()
    expect(await authMod.getSessionUser(expiredAccess)).toBeNull()

    // refresh 过期（以未来时间调用模拟）→ invalid，且不撤销会话
    const expiredRefresh = await authMod.refreshSession(tokens.refreshToken, {
      nowMs: Date.now() + authMod.REFRESH_TOKEN_TTL_MS + 60_000,
    })
    expect(expiredRefresh).toEqual({ ok: false, reason: 'invalid' })

    const rotated = await authMod.refreshSession(tokens.refreshToken)
    expect(rotated.ok).toBe(true)
    if (!rotated.ok) throw new Error('refresh failed')
    expect(await authMod.getSessionUser(rotated.accessToken)).toBe('admin')
  })

  it('并发提交同一 refresh：仅一次轮换出新 refresh，另一个走宽限只发 access', async () => {
    const file = path.join(dir, 't7b.db')
    const { dbMod, authMod } = await loadAuth(file)
    const tokens = (await authMod.login('admin', 'seed-pass-123'))!

    const results = await Promise.all([
      authMod.refreshSession(tokens.refreshToken),
      authMod.refreshSession(tokens.refreshToken),
    ])
    expect(results.every((r) => r.ok)).toBe(true)
    const rotated = results.filter((r): r is Extract<typeof r, { ok: true }> => r.ok && Boolean(r.refreshToken))
    expect(rotated).toHaveLength(1)
    const grace = results.filter((r): r is Extract<typeof r, { ok: true }> => r.ok && !r.refreshToken)
    expect(grace).toHaveLength(1)
    expect(await authMod.getSessionUser(grace[0].accessToken)).toBe('admin')

    const db = await dbMod.getDb()
    const rows = await db.execute({ sql: 'SELECT token_hash, used_at FROM app_refresh_token', args: [] })
    expect(rows.rows).toHaveLength(2)
    const fresh = await authMod.refreshSession(rotated[0].refreshToken!)
    expect(fresh.ok).toBe(true)
  })

  it('模块重载后旧 access 仍有效（签名密钥持久化）', async () => {
    const file = path.join(dir, 't9.db')
    const { authMod } = await loadAuth(file)
    const tokens = (await authMod.login('admin', 'seed-pass-123'))!

    vi.resetModules()
    const authMod2 = await import('../lib/auth')
    expect(await authMod2.getSessionUser(tokens.accessToken)).toBe('admin')
    const refreshed = await authMod2.refreshSession(tokens.refreshToken)
    expect(refreshed.ok).toBe(true)
  })

  it('cookie 序列化：双 cookie 属性齐全，清除时两个都 Max-Age=0', async () => {
    const file = path.join(dir, 't10.db')
    const { authMod } = await loadAuth(file)

    const access = authMod.sessionCookie('a.b.c')
    expect(access).toContain('fs_session=a.b.c;')
    expect(access).toContain('Path=/')
    expect(access).toContain('HttpOnly')
    expect(access).toContain('SameSite=Lax')
    expect(access).toContain('Max-Age=900')

    const refresh = authMod.refreshCookie('r-token')
    expect(refresh).toContain('fs_refresh=r-token;')
    expect(refresh).toContain('Path=/')
    expect(refresh).toContain('HttpOnly')
    expect(refresh).toContain('SameSite=Lax')
    expect(refresh).toContain('Max-Age=2592000')

    expect(authMod.authCookies({ accessToken: 'a.b.c', refreshToken: 'r-token' })).toEqual([access, refresh])
    const cleared = authMod.clearAuthCookies()
    expect(cleared).toHaveLength(2)
    expect(cleared[0]).toContain('fs_session=;')
    expect(cleared[0]).toContain('Max-Age=0')
    expect(cleared[1]).toContain('fs_refresh=;')
    expect(cleared[1]).toContain('Max-Age=0')
  })

  it('B6:ensureDefaultAccount 幂等,重复调用只保留一个账号', async () => {
    const file = path.join(dir, 't11.db')
    const { dbMod, authMod } = await loadAuth(file)

    await authMod.ensureDefaultAccount()
    await authMod.ensureDefaultAccount()

    const db = await dbMod.getDb()
    const rows = await db.execute({ sql: 'SELECT COUNT(*) as n FROM app_account', args: [] })
    expect(Number(rows.rows[0].n)).toBe(1)
  })
})
