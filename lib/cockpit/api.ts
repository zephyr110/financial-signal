import crypto from 'crypto'
import type { NextApiRequest, NextApiResponse } from 'next'
import { sanitizeErrorMessage } from '../safe-json'
import { getSourceHealth } from './repo'
import type { ApiMeta } from './types'

export function requestId(req: NextApiRequest): string {
  const header = req.headers['x-request-id']
  if (typeof header === 'string' && header.length <= 80) return header
  return crypto.randomUUID()
}

export function noStore(res: NextApiResponse): void {
  res.setHeader('Cache-Control', 'no-store, max-age=0')
}

export function sendData<T>(res: NextApiResponse, data: T, meta?: Partial<ApiMeta>): void {
  noStore(res)
  res.status(200).json({
    data,
    meta: {
      ...meta,
      asOf: meta?.asOf || new Date().toISOString(),
      sourceHealth: meta?.sourceHealth || [],
    },
  })
}

export function sendError(
  req: NextApiRequest,
  res: NextApiResponse,
  status: number,
  code: string,
  message: string,
  details?: unknown,
): void {
  noStore(res)
  // 所有错误文案的唯一出口：兜住直接把 err.message 透传的路由（接口地址、模型厂牌不外泄）。
  res.status(status).json({
    error: {
      code,
      message: sanitizeErrorMessage(message),
      details: details ?? null,
      requestId: requestId(req),
    },
  })
}

export function ensureMethod(req: NextApiRequest, res: NextApiResponse, allowed: string[]): boolean {
  if (allowed.includes(req.method || '')) return true
  res.setHeader('Allow', allowed.join(', '))
  sendError(req, res, 405, 'METHOD_NOT_ALLOWED', '请求方法不支持')
  return false
}

/** 浏览器跨站写请求直接拒绝；没有 Origin 的本地脚本仍由登录会话保护。 */
export function ensureSameOrigin(req: NextApiRequest): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

export async function buildMeta(asOf?: string): Promise<ApiMeta> {
  let sourceHealth: ApiMeta['sourceHealth'] = []
  try {
    sourceHealth = await getSourceHealth()
  } catch {
    sourceHealth = []
  }
  return { asOf: asOf || new Date().toISOString(), sourceHealth }
}

export function queryString(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** 分页参数先落到安全整数，避免 Number('abc') = NaN 绑定进 SQL LIMIT。 */
export function queryInt(
  value: string | string[] | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = queryString(value)
  if (!raw?.trim()) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}
