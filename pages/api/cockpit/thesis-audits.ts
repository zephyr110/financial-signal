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
import { enqueueTask, scheduleTaskDrain } from '../../../lib/cockpit/tasks'
import { dismissThesisAudit, listThesisAudits } from '../../../lib/desk/thesis-audit'
import { applyThesisAudit } from '../../../lib/desk/thesis-audit-apply'
import { requestUserId } from '../../../lib/request-user'
import { sanitizeErrorMessage } from '../../../lib/safe-json'

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body === 'string') {
    try { return JSON.parse(body) as Record<string, unknown> } catch { return {} }
  }
  return body && typeof body === 'object' ? body as Record<string, unknown> : {}
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET', 'POST'])) return
  try {
    if (req.method === 'GET') {
      const audits = await listThesisAudits({
        thesisId: queryString(req.query.thesisId),
        limit: queryInt(req.query.limit, 20, 1, 50),
      })
      return sendData(res, { audits }, await buildMeta())
    }

    if (!ensureSameOrigin(req)) return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    const body = bodyObject(req.body)
    const action = typeof body.action === 'string' ? body.action : 'run'

    if (action === 'dismiss' || action === 'apply') {
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (!id || id.length > 80) return sendError(req, res, 400, 'INVALID_ID', '巡检记录 ID 无效')
      if (action === 'dismiss') {
        const ok = await dismissThesisAudit(id)
        if (!ok) return sendError(req, res, 409, 'AUDIT_NOT_DISMISSABLE', '巡检记录不存在、已采纳或已忽略')
        return sendData(res, { audits: await listThesisAudits({ limit: 20 }) }, await buildMeta())
      }
      const result = await applyThesisAudit(id, await requestUserId(req))
      return sendData(res, { ...result, audits: await listThesisAudits({ limit: 20 }) }, await buildMeta())
    }

    if (action !== 'run') return sendError(req, res, 400, 'INVALID_ACTION', 'action 需为 run、dismiss 或 apply')
    const thesisId = typeof body.thesisId === 'string' ? body.thesisId.trim() : ''
    if (thesisId.length > 80) return sendError(req, res, 400, 'INVALID_ID', '论点 ID 无效')
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (code.length > 20) return sendError(req, res, 400, 'INVALID_CODE', '股票代码无效')
    const rawLimit = Number(body.limit)
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(3, Math.floor(rawLimit))) : 2
    // 手动巡检不重复发通知：结论会直接出现在巡检列表，通知留给收盘后的自动巡检。
    const params: Record<string, unknown> = { limit, notify: false }
    if (thesisId) params.thesisIds = [thesisId]
    if (code) params.code = code
    const task = await enqueueTask({ type: 'thesis_audit', params })
    scheduleTaskDrain(0)
    return sendData(res, { task }, await buildMeta())
  } catch (err) {
    sendError(req, res, 400, 'AUDIT_FAILED', err instanceof Error ? sanitizeErrorMessage(err.message) : '巡检操作失败')
  }
}
