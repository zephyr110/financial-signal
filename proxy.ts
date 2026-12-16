import fs from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import {
  ACCESS_TOKEN_TTL_MS,
  REFRESH_COOKIE,
  REFRESH_TOKEN_TTL_MS,
  SESSION_COOKIE,
  getSessionIdentity,
  refreshSession,
} from './lib/auth';
import { isRemoteDbConfigured, readDbConfig } from './lib/db-config';

/**
 * 登录门卫：除公开路径外一律校验 access token cookie。
 * access 过期/缺失但 refresh cookie 有效 → 透明刷新，并把新 access（及轮换后的
 * 新 refresh）同时写入响应 cookie 与转发给路由处理器的请求 cookie。
 * 公开路径：登录页、认证入口 API（login/logout/me/refresh/setup）、健康探活、
 * RSS、事件埋点、会话分享读取（公开只读链接）、cron 接口（机器调用，以
 * CRON_SECRET 鉴权，不走浏览器会话）。
 * 页面未登录 → 307 到 /login?next=<原路径>；API 未登录 → 401。
 */
export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon|manifest|robots.txt).*)'],
};

// 静态资源（public/ 下的 logo、图标等）不走登录门卫，否则未登录时 /logo.png 会被
// 307 到 /login?next=/logo.png 形成循环，登录页品牌 logo 无法显示。
// 放 handler 内判定而非 matcher：matcher 正则区分大小写，/logo.PNG 会漏过门禁形成循环
const STATIC_EXT_RE = /\.(?:png|svg|jpg|jpeg|gif|webp|ico|css|woff2?|js|json|txt|pdf|mp4|webm|html?)$/i;

const PUBLIC_PAGE = ['/login'];
// /api/desktop/runtime 自带 DESKTOP_MODE + 本机 Origin 校验，供内置调度器探测；
// 调度器请求不带会话 cookie，放进白名单才不会先被这里 401。
// /api/auth/account 不在白名单：由 proxy 统一刷新 access 后再转发给 handler。
const PUBLIC_API = new Set([
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/refresh',
  '/api/auth/setup',
  '/api/health',
  '/api/rss',
  '/api/events',
  '/api/desktop/runtime',
]);
const PUBLIC_API_PREFIX = ['/api/cron/'];
const PUBLIC_PREFIX = ['/agent/s/'];

interface RefreshedTokens {
  accessToken: string;
  refreshToken?: string;
}

function isPublic(pathname: string): boolean {
  return PUBLIC_PAGE.includes(pathname)
    || PUBLIC_API.has(pathname)
    || PUBLIC_API_PREFIX.some((p) => pathname.startsWith(p));
}

function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: maxAgeSeconds,
    secure: process.env.NODE_ENV === 'production',
  };
}

/** 在 Cookie 请求头里替换/追加指定 cookie，其余 cookie 原样保留。 */
function withCookieUpdates(header: string, updates: Map<string, string>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawPart of header.split(';')) {
    const part = rawPart.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    const name = (eq === -1 ? part : part.slice(0, eq)).trim();
    const updated = updates.get(name);
    if (updated !== undefined) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(`${name}=${updated}`);
    } else {
      out.push(part);
    }
  }
  for (const [name, value] of updates) {
    if (!seen.has(name)) out.push(`${name}=${value}`);
  }
  return out.join('; ');
}

/** 透明续期响应：路由处理器拿到新 access，浏览器也收到新 Set-Cookie。 */
function nextWithRefreshedTokens(req: NextRequest, tokens: RefreshedTokens): NextResponse {
  const updates = new Map<string, string>([[SESSION_COOKIE, tokens.accessToken]]);
  if (tokens.refreshToken) updates.set(REFRESH_COOKIE, tokens.refreshToken);
  const forwarded = new Headers(req.headers);
  forwarded.set('cookie', withCookieUpdates(req.headers.get('cookie') || '', updates));
  const response = NextResponse.next({ request: { headers: forwarded } });
  response.cookies.set(
    SESSION_COOKIE,
    tokens.accessToken,
    cookieOptions(Math.floor(ACCESS_TOKEN_TTL_MS / 1000)),
  );
  if (tokens.refreshToken) {
    response.cookies.set(
      REFRESH_COOKIE,
      tokens.refreshToken,
      cookieOptions(Math.floor(REFRESH_TOKEN_TTL_MS / 1000)),
    );
  }
  return response;
}

function redirectToLogin(req: NextRequest, pathname: string, search: string) {
  const loginUrl = new URL(`/login?next=${encodeURIComponent(pathname + search)}`, req.url);
  return NextResponse.redirect(loginUrl);
}

export default async function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;

  // 桌面首启:主库文件尚未创建时放行首页(欢迎引导);login 走独立 auth.db,不抢先建主库
  // 远端库本就不落地文件，不能因为"文件不存在"永久放行首页。
  if (process.env.DESKTOP_MODE === '1' && pathname === '/') {
    const localDbPath = process.env.NEWS_DB_PATH;
    const remoteConfigured = isRemoteDbConfigured(process.env, readDbConfig());
    if (
      localDbPath
      && !localDbPath.startsWith(':')
      && !fs.existsSync(localDbPath)
      && !remoteConfigured
    ) {
      return NextResponse.next();
    }
  }

  if (STATIC_EXT_RE.test(pathname)) return NextResponse.next();
  if (PUBLIC_PREFIX.some((p) => pathname.startsWith(p))) return NextResponse.next();
  // 分享链接只读公开；创建/撤销必须登录，否则任何人都能给任意会话生成公开地址。
  if (pathname === '/api/agent-share' && req.method === 'GET') return NextResponse.next();
  if (isPublic(pathname)) return NextResponse.next();

  const isApi = pathname.startsWith('/api/');
  const accessToken = req.cookies.get(SESSION_COOKIE)?.value;
  const refreshToken = req.cookies.get(REFRESH_COOKIE)?.value;
  if (!accessToken && !refreshToken) {
    if (isApi) return NextResponse.json({ error: '未登录' }, { status: 401 });
    return redirectToLogin(req, pathname, search);
  }

  try {
    let identity = accessToken ? await getSessionIdentity(accessToken) : null;
    let refreshedTokens: RefreshedTokens | null = null;
    if (!identity && refreshToken) {
      const result = await refreshSession(refreshToken);
      if (result.ok) {
        identity = result.identity;
        refreshedTokens = { accessToken: result.accessToken, refreshToken: result.refreshToken };
      }
    }
    if (!identity) {
      if (isApi) return NextResponse.json({ error: '登录已过期' }, { status: 401 });
      return redirectToLogin(req, pathname, search);
    }
    if (refreshedTokens) return nextWithRefreshedTokens(req, refreshedTokens);
  } catch (error) {
    console.error('[proxy] session check error:', error);
    // DB 不可用等异常：放行页面（页面自身 /api/auth/me 会兜底引导登录），API 保守拒绝
    if (isApi) {
      return NextResponse.json({ error: '服务暂时不可用' }, { status: 503 });
    }
  }
  return NextResponse.next();
}
