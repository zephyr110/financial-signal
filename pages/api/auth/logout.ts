import {
  logout,
  clearAuthCookies,
  SESSION_COOKIE,
  REFRESH_COOKIE,
} from '../../../lib/auth';

function readCookie(req: any, name: string): string | undefined {
  const parsed = req.cookies?.[name];
  if (parsed) return parsed;
  const header = req.headers?.cookie || '';
  return header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1];
}

/** POST /api/auth/logout → 撤销整族会话（access + refresh）并清除两个 cookie。 */
export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: `Method ${req.method} not allowed` });
  }
  await logout({
    accessToken: readCookie(req, SESSION_COOKIE),
    refreshToken: readCookie(req, REFRESH_COOKIE),
  });
  res.setHeader('Set-Cookie', clearAuthCookies());
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ok: true });
}
