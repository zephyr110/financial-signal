import type { NextApiRequest, NextApiResponse } from 'next'
import { buildMeta, ensureMethod, ensureSameOrigin, queryInt, queryString, sendData, sendError } from '../../../lib/cockpit/api'
import { enqueueTask, scheduleTaskDrain } from '../../../lib/cockpit/tasks'
import { getInvestigation, retryInvestigation } from '../../../lib/desk/investigation'
import {
  buildResearchPlan,
  createResearchPlay,
  listResearchPlays,
  type ResearchPlayInput,
} from '../../../lib/desk/research-play'
import { sanitizeErrorMessage } from '../../../lib/safe-json'

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body === 'string') {
    try { return JSON.parse(body) as Record<string, unknown> } catch { return {} }
  }
  return body && typeof body === 'object' ? body as Record<string, unknown> : {}
}

function pickInput(body: Record<string, unknown>): ResearchPlayInput {
  return {
    template: body.template,
    code: body.code,
    industry: body.industry,
    focus: body.focus,
  }
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET', 'POST'])) return
  try {
    if (req.method === 'GET') {
      const id = queryString(req.query.id)
      if (id) {
        const investigation = await getInvestigation(id)
        if (!investigation || !investigation.plan) {
          return sendError(req, res, 404, 'PLAY_NOT_FOUND', '研究任务不存在')
        }
        return sendData(res, { investigation }, await buildMeta())
      }
      const plays = await listResearchPlays(queryInt(req.query.limit, 20, 1, 50))
      return sendData(res, { plays }, await buildMeta())
    }

    if (!ensureSameOrigin(req)) return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    const body = bodyObject(req.body)
    const action = typeof body.action === 'string' ? body.action : ''

    // plan 只算不写：预览确认前不落库，避免草稿行与篡改面。
    if (action === 'plan') {
      const plan = await buildResearchPlan(pickInput(body))
      return sendData(res, { plan }, await buildMeta())
    }

    if (action === 'start') {
      const { plan, investigation, created } = await createResearchPlay(pickInput(body))
      let task = null
      if (created && investigation.status === 'queued') {
        task = await enqueueTask({ type: 'desk_investigation', params: { investigationId: investigation.id } })
        scheduleTaskDrain()
      }
      return sendData(res, { plan, investigation, created, task }, await buildMeta())
    }

    if (action === 'retry') {
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (!id || id.length > 80) return sendError(req, res, 400, 'INVALID_ID', '研究任务 ID 无效')
      const current = await getInvestigation(id)
      if (!current || !current.plan) return sendError(req, res, 404, 'PLAY_NOT_FOUND', '研究任务不存在')
      if (current.status !== 'failed') {
        return sendError(req, res, 409, 'PLAY_NOT_RETRYABLE', '只有失败的研究任务可以重试')
      }
      const retried = await retryInvestigation(id)
      if (!retried) return sendError(req, res, 404, 'PLAY_NOT_FOUND', '研究任务不存在')
      let task = null
      if (retried.created && retried.investigation.status === 'queued') {
        task = await enqueueTask({ type: 'desk_investigation', params: { investigationId: id } })
        scheduleTaskDrain()
      }
      return sendData(res, { investigation: retried.investigation, created: retried.created, task }, await buildMeta())
    }

    return sendError(req, res, 400, 'INVALID_ACTION', 'action 需为 plan、start 或 retry')
  } catch (err) {
    sendError(req, res, 400, 'PLAY_FAILED', err instanceof Error ? sanitizeErrorMessage(err.message) : '研究任务操作失败')
  }
}
