import crypto from 'crypto';
import type { Client } from '@libsql/client';
import { getAuthDb } from './authDb';

/**
 * 双 token 登录认证（单账号模式）：
 * - app_account 存 scrypt 密码哈希 + 盐；首次启动种子账号 admin，初始密码
 *   取 ADMIN_INITIAL_PASSWORD（部署者可显式配置），否则随机生成并打印到日志一次
 * - access token：HMAC-SHA256 签名的 JWT（15 分钟），放 fs_session cookie；
 *   校验时仍查 app_auth_session，logout/改密/重放撤销即时生效
 * - refresh token：256 位随机串（30 天），放 fs_refresh cookie，库里只存 SHA-256；
 *   每次刷新轮换一次（旧 token 记 used_at）；10 秒并发宽限内旧 token 可换新
 *   access 但不轮换（不覆盖其他并发响应刚写的新 refresh cookie），超过宽限
 *   再次使用视为重放并撤销整个会话
 */

export const SESSION_COOKIE = 'fs_session';
export const REFRESH_COOKIE = 'fs_refresh';
export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 兼容旧导出名：现在表示 access token 的有效期。 */
export const SESSION_TTL_MS = ACCESS_TOKEN_TTL_MS;
export const REFRESH_REUSE_GRACE_MS = 10 * 1000;

const ACCESS_TOKEN_TYP = 'access';
const ACCESS_TOKEN_ALG = 'HS256';
const ACCESS_SECRET_KEY = 'access_token_secret';

/** token 存库前哈希（SHA-256）：DB 泄露时无法直接冒用会话。
 * 导出供测试直接复用（避免测试复制实现造成分叉）。 */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** 随机初始密码（12 字节 = 96 位熵，URL-safe base64url 编码，16 字符）。 */
function randomPassword(): string {
  return crypto.randomBytes(12).toString('base64url');
}

/**
 * 无账号时创建默认账号。初始密码：环境变量 ADMIN_INITIAL_PASSWORD 优先（部署者
 * 显式配置，适合首启初始化脚本）；否则随机生成，仅在创建时打印一次到日志
 * （本地开发可见；生产请通过 env 配置或创建后立即在「设置 → 账户」修改）。
 * 桌面端(DESKTOP_MODE)无 ADMIN_INITIAL_PASSWORD 时不自动建号：随机密码打印
 * 到 stdout,而 Finder 启动的 .app 无可见日志 → 新装机用户将永远无法登录。
 * 桌面首启改由登录页「设置初始密码」引导(setupAccount / POST /api/auth/setup)。
 */
export async function ensureDefaultAccount(): Promise<void> {
  const db = await getAuthDb();
  const row = await db.execute({ sql: 'SELECT COUNT(*) as n FROM app_account', args: [] });
  if (Number(row.rows[0].n) === 0) {
    const explicit = process.env.ADMIN_INITIAL_PASSWORD;
    if (!explicit && process.env.DESKTOP_MODE === '1') {
      return;
    }
    const username = process.env.ADMIN_INITIAL_USERNAME || 'admin';
    const initialPassword = explicit || randomPassword();
    const { hash, salt } = hashPassword(initialPassword);
    // B6:并发首启两个请求同时 COUNT=0 时,第二个 INSERT 撞 UNIQUE(username)
    // 会被 OR IGNORE 静默吞掉(而非 500)——种子账号只建一次
    const inserted = await db.execute({
      sql: 'INSERT OR IGNORE INTO app_account (username, password_hash, salt) VALUES (?, ?, ?)',
      args: [username, hash, salt],
    });
    if (!explicit && inserted.rowsAffected === 1) {
      // 随机初始密码只此一次输出；用户登录后应立即在「设置 → 账户」修改密码
      console.warn(
        `[auth] 已创建默认账号 "${username}"，初始密码: ${initialPassword} —— 请登录后立即修改密码。` +
        (process.env.VERCEL ? '（生产环境建议设置 ADMIN_INITIAL_PASSWORD 环境变量）' : '')
      );
    }
  }
}

export interface SessionIdentity {
  username: string;
  userId: number;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export interface SetupAccountResult {
  ok: boolean;
  error?: string;
  tokens?: AuthTokens;
}

function randomSessionId(): string {
  return crypto.randomBytes(16).toString('hex');
}

function randomRefreshToken(): string {
  // 256 位随机熵,固定 randomBytes(32) 熵源——不设 randomUUID fallback:
  // globalThis.crypto 在 Node 19+ 才默认全局,Node 18 需 flag;fallback 反而
  // 引入 Date.now+Math.random 弱熵路径(见 createAgentShare 同款注释)。
  return crypto.randomBytes(32).toString('base64url');
}

function encodeBase64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** 严格 base64url 解码：拒绝非规范编码，避免同一 token 有多种可接受写法。 */
function decodeBase64Url(input: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const buf = Buffer.from(input, 'base64url');
  return buf.toString('base64url') === input ? buf : null;
}

let tokenSecretPromise: Promise<string> | undefined;

async function loadTokenSecret(): Promise<string> {
  const db = await getAuthDb();
  // 签名密钥落库(而非进程内存随机):多实例/重启后 access token 仍可校验。
  // INSERT OR IGNORE + SELECT 保证并发首启时所有实例读到同一把密钥。
  await db.execute({
    sql: 'INSERT OR IGNORE INTO app_auth_config (key, value) VALUES (?, ?)',
    args: [ACCESS_SECRET_KEY, crypto.randomBytes(32).toString('hex')],
  });
  const row = await db.execute({
    sql: 'SELECT value FROM app_auth_config WHERE key = ?',
    args: [ACCESS_SECRET_KEY],
  });
  const value = row.rows[0] ? String(row.rows[0].value) : '';
  if (!value) throw new Error('auth token secret unavailable');
  return value;
}

async function getTokenSecret(): Promise<string> {
  const fromEnv = process.env.AUTH_TOKEN_SECRET?.trim();
  if (fromEnv) return fromEnv;
  if (!tokenSecretPromise) {
    tokenSecretPromise = loadTokenSecret().catch((err) => {
      tokenSecretPromise = undefined;
      throw err;
    });
  }
  return tokenSecretPromise;
}

function signInput(signingInput: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
}

/** 签发 access token。nowMs/ttlMs 可注入，供测试构造过期令牌。 */
export async function signAccessToken(
  userId: number,
  sessionId: string,
  opts: { nowMs?: number; ttlMs?: number } = {},
): Promise<string> {
  const nowMs = opts.nowMs ?? Date.now();
  const ttlMs = opts.ttlMs ?? ACCESS_TOKEN_TTL_MS;
  const iat = Math.floor(nowMs / 1000);
  const exp = Math.floor((nowMs + ttlMs) / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: ACCESS_TOKEN_ALG, typ: 'JWT' }));
  const payload = encodeBase64Url(JSON.stringify({
    sub: String(userId),
    sid: sessionId,
    typ: ACCESS_TOKEN_TYP,
    jti: crypto.randomBytes(12).toString('hex'),
    iat,
    exp,
  }));
  const signingInput = `${header}.${payload}`;
  return `${signingInput}.${signInput(signingInput, await getTokenSecret())}`;
}

export interface VerifiedAccessToken {
  userId: number;
  sessionId: string;
}

export async function verifyAccessToken(
  token: string | undefined | null,
  opts: { nowMs?: number; ignoreExpiration?: boolean } = {},
): Promise<VerifiedAccessToken | null> {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;
  const headerBuf = decodeBase64Url(headerPart);
  const payloadBuf = decodeBase64Url(payloadPart);
  const signatureBuf = decodeBase64Url(signaturePart);
  if (!headerBuf || !payloadBuf || !signatureBuf) return null;

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(headerBuf.toString('utf8'));
    payload = JSON.parse(payloadBuf.toString('utf8'));
  } catch {
    return null;
  }
  if (!header || header.alg !== ACCESS_TOKEN_ALG || header.typ !== 'JWT') return null;

  const expected = Buffer.from(await signInput(`${headerPart}.${payloadPart}`, await getTokenSecret()), 'base64url');
  if (signatureBuf.length !== expected.length || !crypto.timingSafeEqual(signatureBuf, expected)) return null;

  if (!payload || payload.typ !== ACCESS_TOKEN_TYP) return null;
  if (typeof payload.sub !== 'string' || !/^[1-9]\d*$/.test(payload.sub)) return null;
  if (typeof payload.sid !== 'string' || !payload.sid) return null;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return null;
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  if (!opts.ignoreExpiration && payload.exp <= nowSec) return null;
  const userId = Number(payload.sub);
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  return { userId, sessionId: payload.sid };
}

async function maybeCleanupAuth(db: Client, nowMs = Date.now()): Promise<void> {
  if (Math.random() >= 0.05) return;
  try {
    const nowIso = new Date(nowMs).toISOString();
    await db.batch([
      { sql: 'DELETE FROM app_auth_session WHERE expires_at <= ?', args: [nowIso] },
      {
        sql: 'DELETE FROM app_refresh_token WHERE expires_at <= ? OR session_id NOT IN (SELECT id FROM app_auth_session)',
        args: [nowIso],
      },
    ]);
  } catch { /* 清理失败不影响主流程 */ }
}

async function createAuthSession(userId: number): Promise<AuthTokens> {
  const db = await getAuthDb();
  const now = Date.now();
  const sessionId = randomSessionId();
  const refreshToken = randomRefreshToken();
  const expiresAt = new Date(now + REFRESH_TOKEN_TTL_MS).toISOString();
  const accessToken = await signAccessToken(userId, sessionId, { nowMs: now });
  await db.batch([
    {
      sql: 'INSERT INTO app_auth_session (id, user_id, expires_at) VALUES (?, ?, ?)',
      args: [sessionId, userId, expiresAt],
    },
    {
      sql: 'INSERT INTO app_refresh_token (token_hash, session_id, expires_at) VALUES (?, ?, ?)',
      args: [hashToken(refreshToken), sessionId, expiresAt],
    },
  ]);
  await maybeCleanupAuth(db, now);
  return { accessToken, refreshToken };
}

async function revokeAuthSession(db: Client, sessionId: string): Promise<void> {
  await db.batch([
    { sql: 'DELETE FROM app_refresh_token WHERE session_id = ?', args: [sessionId] },
    { sql: 'DELETE FROM app_auth_session WHERE id = ?', args: [sessionId] },
  ]);
}

/** 桌面首启初始化账号(用户主动设置初始密码,替代不可见的随机种子密码)。
 * 仅无账号时可用;成功后直接签发会话。Web 端不开放(API 层 403)。 */
export async function setupAccount(username: string, password: string): Promise<SetupAccountResult> {
  const u = username.trim();
  if (u.length < 2) return { ok: false, error: '登录名至少 2 个字符' };
  if (password.length < 6) return { ok: false, error: '密码至少 6 位' };
  const db = await getAuthDb();
  const cnt = await db.execute({ sql: 'SELECT COUNT(*) as n FROM app_account', args: [] });
  if (Number(cnt.rows[0].n) > 0) return { ok: false, error: '账号已初始化' };
  const { hash, salt } = hashPassword(password);
  // OR IGNORE + rowsAffected:并发双开窗口同时 setup 时输家静默拒绝(而非 500)
  const inserted = await db.execute({
    sql: 'INSERT OR IGNORE INTO app_account (username, password_hash, salt) VALUES (?, ?, ?)',
    args: [u, hash, salt],
  });
  if (inserted.rowsAffected === 0) return { ok: false, error: '账号已初始化' };
  const tokens = await createAuthSession(Number(inserted.lastInsertRowid));
  return { ok: true, tokens };
}

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}

export function verifyPassword(password: string, hash: string, salt: string): boolean {
  const candidate = crypto.scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 校验账号密码；成功签发双 token 并返回（失败返回 null）。 */
export async function login(username: string, password: string): Promise<AuthTokens | null> {
  await ensureDefaultAccount();
  const db = await getAuthDb();
  const row = await db.execute({
    sql: 'SELECT id, username, password_hash, salt FROM app_account WHERE username = ?',
    args: [username.trim()],
  });
  if (row.rows.length === 0 || !verifyPassword(password, String(row.rows[0].password_hash), String(row.rows[0].salt))) {
    // 失败延迟：scrypt 校验本身已有成本，叠加固定延迟压低在线爆破速率
    await new Promise((r) => setTimeout(r, 400));
    return null;
  }
  const acc = row.rows[0] as Record<string, unknown>;
  return createAuthSession(Number(acc.id));
}

/** access token 有效、会话未过期/未撤销 → 返回账号名与账号 id；否则 null。 */
export async function getSessionIdentity(token: string | undefined | null): Promise<SessionIdentity | null> {
  if (!token) return null;
  const verified = await verifyAccessToken(token);
  if (!verified) return null;
  const db = await getAuthDb();
  const row = await db.execute({
    sql: `SELECT s.id, s.user_id, s.expires_at, a.username
          FROM app_auth_session s JOIN app_account a ON a.id = s.user_id
          WHERE s.id = ? LIMIT 1`,
    args: [verified.sessionId],
  });
  if (row.rows.length === 0) return null;
  const acc = row.rows[0] as Record<string, unknown>;
  if (Number(acc.user_id) !== verified.userId) return null;
  const expiresAt = new Date(String(acc.expires_at)).getTime();
  if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) return null;
  const userId = Number(acc.user_id);
  if (!Number.isInteger(userId) || userId <= 0) return null;
  return { username: String(acc.username), userId };
}

/** 保留旧签名：只关心账户名的调用方不必解构。 */
export async function getSessionUser(token: string | undefined | null): Promise<string | null> {
  return (await getSessionIdentity(token))?.username ?? null;
}

export type RefreshResult =
  | { ok: true; accessToken: string; refreshToken?: string; identity: SessionIdentity }
  | { ok: false; reason: 'invalid' | 'reused' };

interface RefreshRow {
  session_id: string;
  expires_at: string;
  session_expires_at: string;
  used_at: string | null;
  user_id: number;
  username: string;
}

async function loadRefreshRow(db: Client, tokenHash: string): Promise<RefreshRow | null> {
  const row = await db.execute({
    sql: `SELECT r.session_id, r.expires_at, r.used_at,
                 s.expires_at AS session_expires_at, s.user_id, a.username
          FROM app_refresh_token r
          JOIN app_auth_session s ON s.id = r.session_id
          JOIN app_account a ON a.id = s.user_id
          WHERE r.token_hash = ? LIMIT 1`,
    args: [tokenHash],
  });
  return row.rows.length > 0 ? (row.rows[0] as unknown as RefreshRow) : null;
}

function refreshRowIdentity(row: RefreshRow): SessionIdentity | null {
  const userId = Number(row.user_id);
  if (!Number.isInteger(userId) || userId <= 0) return null;
  return { username: String(row.username), userId };
}

/** 轮换 refresh token：旧 token 在 10 秒宽限内重放只换 access（不轮换），
 * 超过宽限重放则撤销整个会话；正常轮换换发新 refresh 并顺延 30 天。 */
export async function refreshSession(
  refreshToken: string | undefined | null,
  opts: { nowMs?: number } = {},
): Promise<RefreshResult> {
  if (!refreshToken) return { ok: false, reason: 'invalid' };
  const db = await getAuthDb();
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const tokenHash = hashToken(refreshToken);
  const row = await loadRefreshRow(db, tokenHash);
  if (!row) return { ok: false, reason: 'invalid' };

  const refreshExpires = new Date(String(row.expires_at)).getTime();
  const sessionExpires = new Date(String(row.session_expires_at)).getTime();
  if (
    Number.isNaN(refreshExpires) || refreshExpires <= nowMs
    || Number.isNaN(sessionExpires) || sessionExpires <= nowMs
  ) {
    return { ok: false, reason: 'invalid' };
  }
  const identity = refreshRowIdentity(row);
  if (!identity) return { ok: false, reason: 'invalid' };
  const sessionId = String(row.session_id);

  if (row.used_at) {
    const usedAt = new Date(String(row.used_at)).getTime();
    if (Number.isFinite(usedAt) && nowMs - usedAt <= REFRESH_REUSE_GRACE_MS) {
      const accessToken = await signAccessToken(identity.userId, sessionId, { nowMs });
      return { ok: true, accessToken, identity };
    }
    await revokeAuthSession(db, sessionId);
    return { ok: false, reason: 'reused' };
  }

  const nextRefreshToken = randomRefreshToken();
  const nextExpiresIso = new Date(nowMs + REFRESH_TOKEN_TTL_MS).toISOString();
  const tx = await db.transaction('write');
  let claimed = false;
  try {
    const claim = await tx.execute({
      sql: 'UPDATE app_refresh_token SET used_at = ? WHERE token_hash = ? AND used_at IS NULL',
      args: [nowIso, tokenHash],
    });
    if (claim.rowsAffected === 1) {
      await tx.execute({
        sql: 'INSERT INTO app_refresh_token (token_hash, session_id, expires_at) VALUES (?, ?, ?)',
        args: [hashToken(nextRefreshToken), sessionId, nextExpiresIso],
      });
      await tx.execute({
        sql: 'UPDATE app_auth_session SET expires_at = ? WHERE id = ?',
        args: [nextExpiresIso, sessionId],
      });
      await tx.commit();
      claimed = true;
    } else {
      await tx.rollback();
    }
  } catch (err) {
    try { await tx.rollback(); } catch { /* 事务可能已关闭 */ }
    throw err;
  }

  if (!claimed) {
    // 并发请求已抢走轮换：重新读取，落在宽限期则只发 access、不覆盖新 refresh cookie。
    const fresh = await loadRefreshRow(db, tokenHash);
    if (!fresh) return { ok: false, reason: 'invalid' };
    const freshIdentity = refreshRowIdentity(fresh);
    const freshRefreshExpires = new Date(String(fresh.expires_at)).getTime();
    const freshSessionExpires = new Date(String(fresh.session_expires_at)).getTime();
    if (
      !freshIdentity
      || Number.isNaN(freshRefreshExpires) || freshRefreshExpires <= nowMs
      || Number.isNaN(freshSessionExpires) || freshSessionExpires <= nowMs
    ) {
      return { ok: false, reason: 'invalid' };
    }
    const freshUsedAt = fresh.used_at ? new Date(String(fresh.used_at)).getTime() : NaN;
    if (Number.isFinite(freshUsedAt) && nowMs - freshUsedAt <= REFRESH_REUSE_GRACE_MS) {
      const accessToken = await signAccessToken(freshIdentity.userId, String(fresh.session_id), { nowMs });
      return { ok: true, accessToken, identity: freshIdentity };
    }
    if (Number.isFinite(freshUsedAt)) {
      await revokeAuthSession(db, String(fresh.session_id));
      return { ok: false, reason: 'reused' };
    }
    return { ok: false, reason: 'invalid' };
  }

  const accessToken = await signAccessToken(identity.userId, sessionId, { nowMs });
  await maybeCleanupAuth(db, nowMs);
  return { ok: true, accessToken, refreshToken: nextRefreshToken, identity };
}

export interface LogoutTokens {
  accessToken?: string | null;
  refreshToken?: string | null;
}

/** 注销：凭 refresh 或（即使已过期的）access 找到会话，整族删除。 */
export async function logout(tokens: LogoutTokens | null | undefined): Promise<void> {
  const accessToken = tokens?.accessToken;
  const refreshToken = tokens?.refreshToken;
  if (!accessToken && !refreshToken) return;
  const db = await getAuthDb();
  const sessionIds = new Set<string>();
  if (refreshToken) {
    const row = await db.execute({
      sql: 'SELECT session_id FROM app_refresh_token WHERE token_hash = ? LIMIT 1',
      args: [hashToken(refreshToken)],
    });
    if (row.rows[0]?.session_id) sessionIds.add(String(row.rows[0].session_id));
  }
  if (accessToken) {
    const verified = await verifyAccessToken(accessToken, { ignoreExpiration: true });
    if (verified) sessionIds.add(verified.sessionId);
  }
  if (sessionIds.size === 0) return;
  const statements = [];
  for (const sid of sessionIds) {
    statements.push({ sql: 'DELETE FROM app_refresh_token WHERE session_id = ?', args: [sid] });
    statements.push({ sql: 'DELETE FROM app_auth_session WHERE id = ?', args: [sid] });
  }
  await db.batch(statements);
}

export interface ChangeAccountResult {
  ok: boolean;
  error?: string;
}

/**
 * 修改登录名/密码（需当前密码验证）。
 * 修改登录名时校验唯一性；密码至少 6 位。
 */
export async function changeAccount(opts: {
  currentPassword: string;
  username?: string;
  password?: string;
}): Promise<ChangeAccountResult> {
  await ensureDefaultAccount();
  const db = await getAuthDb();
  const row = await db.execute({ sql: 'SELECT id, username, password_hash, salt FROM app_account LIMIT 1', args: [] });
  if (row.rows.length === 0) return { ok: false, error: '账号不存在' };
  const acc = row.rows[0] as Record<string, unknown>;
  if (!verifyPassword(opts.currentPassword, String(acc.password_hash), String(acc.salt))) {
    // 与 login 同款失败延迟:该端点校验的是"改密钥匙",无延迟等于凭据接管的高速通道
    await new Promise((r) => setTimeout(r, 400));
    return { ok: false, error: '当前密码不正确' };
  }

  const nextUsername = opts.username?.trim() ?? String(acc.username);
  if (nextUsername.length < 2) return { ok: false, error: '登录名至少 2 个字符' };
  if (nextUsername !== String(acc.username)) {
    const exists = await db.execute({ sql: 'SELECT id FROM app_account WHERE username = ?', args: [nextUsername] });
    if (exists.rows.length > 0) return { ok: false, error: '登录名已存在' };
  }
  if (opts.password && opts.password.length < 6) {
    return { ok: false, error: '新密码至少 6 位' };
  }

  const usernameChanged = nextUsername !== String(acc.username);
  const passwordChanged = Boolean(opts.password);
  if (!usernameChanged && !passwordChanged) {
    // 没有任何实际变更(如前端误提交)不吊销会话
    return { ok: true };
  }
  // UPDATE + DELETE 同批原子提交(单事务):任一步失败都不留下
  // "密码已改但会话未清"或"会话已清但密码未改"的中间态
  const statements = [];
  if (passwordChanged) {
    const { hash, salt } = hashPassword(opts.password);
    statements.push({
      sql: 'UPDATE app_account SET username = ?, password_hash = ?, salt = ? WHERE id = ?',
      args: [nextUsername, hash, salt, acc.id],
    });
  } else {
    statements.push({ sql: 'UPDATE app_account SET username = ? WHERE id = ?', args: [nextUsername, acc.id] });
  }
  // B1:凭据变更后吊销全部会话——已泄露的 access/refresh cookie 不得在改密/改名后继续有效
  // (单账号模式:清空即当前用户重登,成本可忽略)；旧 app_session 表顺手清空
  statements.push({ sql: 'DELETE FROM app_refresh_token', args: [] });
  statements.push({ sql: 'DELETE FROM app_auth_session', args: [] });
  statements.push({ sql: 'DELETE FROM app_session', args: [] });
  await db.batch(statements);
  return { ok: true };
}

function cookieSuffix(): string {
  return process.env.NODE_ENV === 'production' ? '; Secure' : '';
}

/** access token cookie（httpOnly + SameSite=Lax，生产环境加 Secure，15 分钟）。 */
export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ACCESS_TOKEN_TTL_MS / 1000)}${cookieSuffix()}`;
}

/** refresh token cookie：Path=/ 是为了让 proxy 在所有受保护请求上都能静默轮换。 */
export function refreshCookie(token: string): string {
  return `${REFRESH_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(REFRESH_TOKEN_TTL_MS / 1000)}${cookieSuffix()}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSuffix()}`;
}

export function clearRefreshCookie(): string {
  return `${REFRESH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSuffix()}`;
}

export function authCookies(tokens: AuthTokens): string[] {
  return [sessionCookie(tokens.accessToken), refreshCookie(tokens.refreshToken)];
}

export function clearAuthCookies(): string[] {
  return [clearSessionCookie(), clearRefreshCookie()];
}
