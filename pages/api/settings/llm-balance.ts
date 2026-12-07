import { getSessionUser, SESSION_COOKIE } from '../../../lib/auth';
import { getLlmBalance } from '../../../lib/llm/balance';

/** 模型账户余额：只回传余额数字与状态，API Key 永不出后端。 */
export default async function handler(req: any, res: any) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const username = await getSessionUser(req.cookies?.[SESSION_COOKIE]);
  if (!username) return res.status(401).json({ error: '未登录' });

  res.setHeader('Cache-Control', 'no-store');
  const balance = await getLlmBalance();
  res.status(200).json(balance);
}
