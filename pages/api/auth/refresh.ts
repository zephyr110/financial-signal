import {
  refreshSession,
  sessionCookie,
  refreshCookie,
  REFRESH_COOKIE,
} from '../../../lib/auth';

function readCookie(req: any, name: string): string | undefined {
  const parsed = req.cookies?.[name];
  if (parsed) return parsed;
  const header = req.headers?.cookie || '';
  return header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1];
}

/** POST /api/auth/refresh → 用 refresh cookie 换新 access（及轮换后的新 refresh）。
 * 失败不清 cookie：并发请求/多标签页下避免误删刚写入的新 refresh。 */
export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: `Method ${req.method} not allowed` });
  }
  res.setHeader('Cache-Control', 'no-store');
  const refreshToken = readCookie(req, REFRESH_COOKIE);
  if (!refreshToken) return res.status(401).json({ error: '登录已过期' });
  const result = await refreshSession(refreshToken);
  if (!result.ok) return res.status(401).json({ error: '登录已过期' });
  const cookies = [sessionCookie(result.accessToken)];
  if (result.refreshToken) cookies.push(refreshCookie(result.refreshToken));
  res.setHeader('Set-Cookie', cookies);
  res.status(200).json({ ok: true });
}
