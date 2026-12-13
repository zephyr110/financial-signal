import type { NextApiRequest, NextApiResponse } from 'next'
import {
  buildMeta,
  ensureMethod,
  ensureSameOrigin,
  queryInt,
  queryString,
  sendData,
  sendError,
} from '../../../lib/cockpit/api'
import {
  createResearchWatch,
  deleteResearchWatch,
  listResearchWatches,
  scanResearchWatches,
  updateResearchWatch,
  type ResearchWatchInput,
} from '../../../lib/desk/research-watch'
import { requestUserId } from '../../../lib/request-user'
import { sanitizeErrorMessage } from '../../../lib/safe-json'

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body === 'string') {
    try { return JSON.parse(body) as Record<string, unknown> } catch { return {} }
  }
  return body && typeof body === 'object' ? body as Record<string, unknown> : {}
}

function pickRule(body: Record<string, unknown>): ResearchWatchInput {
  return {
    name: body.name,
    codes: body.codes,
    keywords: body.keywords,
    triggerType: body.triggerType,
    thresholdPct: body.thresholdPct,
    cooldownMinutes: body.cooldownMinutes,
    dailyLimit: body.dailyLimit,
    enabled: body.enabled,
  }
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET', 'POST', 'PATCH', 'DELETE'])) return
  const userId = await requestUserId(req)
  try {
    if (req.method === 'GET') {
      const watches = await listResearchWatches({
        userId,
        limit: queryInt(req.query.limit, 50, 1, 100),
      })
      return sendData(res, { watches }, await buildMeta())
    }

    if (!ensureSameOrigin(req)) return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    const body = req.method === 'DELETE' ? {} : bodyObject(req.body)

    if (req.method === 'DELETE') {
      const id = queryString(req.query.id) || (typeof body.id === 'string' ? body.id : '')
      if (!id || id.length > 80) return sendError(req, res, 400, 'INVALID_ID', '值守规则 ID 无效')
      const ok = await deleteResearchWatch(id, userId)
      if (!ok) return sendError(req, res, 404, 'WATCH_NOT_FOUND', '值守规则不存在')
      return sendData(res, { watches: await listResearchWatches({ userId }) }, await buildMeta())
    }

    if (req.method === 'PATCH') {
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (!id || id.length > 80) return sendError(req, res, 400, 'INVALID_ID', '值守规则 ID 无效')
      const patch = pickRule(body)
      const updated = await updateResearchWatch(id, patch, userId)
      if (!updated) return sendError(req, res, 404, 'WATCH_NOT_FOUND', '值守规则不存在')
      return sendData(res, { watch: updated }, await buildMeta())
    }

    // POST 有两种动作：action=scan 立即扫描；缺省创建规则。
    if (body.action === 'scan') {
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (id.length > 80) return sendError(req, res, 400, 'INVALID_ID', '值守规则 ID 无效')
      // 手动扫描不发提醒；命中结果直接回传页面。
      const result = await scanResearchWatches({ id: id || undefined, userId, notify: false })
      const watches = await listResearchWatches({ userId })
      return sendData(res, { ...result, watches }, await buildMeta())
    }

    const watch = await createResearchWatch(pickRule(body), userId)
    return sendData(res, { watch, watches: await listResearchWatches({ userId }) }, await buildMeta())
  } catch (err) {
    sendError(req, res, 400, 'WATCH_FAILED', err instanceof Error ? sanitizeErrorMessage(err.message) : '值守操作失败')
  }
}
