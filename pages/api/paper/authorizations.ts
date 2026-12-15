import type { NextApiRequest, NextApiResponse } from 'next'
import { ensureMethod, ensureSameOrigin, sendError } from '../../../lib/cockpit/api'
import { bodyObject, sendPaperData, sendPaperError } from '../../../lib/paper/api'
import { PAPER_CONSENT_VERSION } from '../../../lib/paper/consent'
import { grantPaperAuthorization } from '../../../lib/paper/experiment'
import { getCurrentPaperExperiment, getLatestPaperAuthorization, getPaperExperiment } from '../../../lib/paper/repo'

/**
 * GET /api/paper/authorizations —— 最近一次授权（含已吊销记录，用于展示暂停原因）。
 * POST /api/paper/authorizations —— 授权投资顾问在风险档位内自动交易；换档位需先重置。
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET', 'POST'])) return
  try {
    if (req.method === 'GET') {
      const requested = typeof req.query.experimentId === 'string' ? req.query.experimentId : null
      const experiment = requested ? await getPaperExperiment(requested) : await getCurrentPaperExperiment()
      if (!experiment) return sendPaperData(res, 200, { experimentId: null, authorization: null })
      return sendPaperData(res, 200, {
        experimentId: experiment.id,
        status: experiment.status,
        authorization: await getLatestPaperAuthorization(experiment.id),
      })
    }

    if (!ensureSameOrigin(req)) return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    const body = bodyObject(req.body)
    if (body.consentVersion !== PAPER_CONSENT_VERSION) {
      return sendError(req, res, 400, 'INVALID_INPUT', '授权说明已更新，请刷新页面后重新确认')
    }
    const authorization = await grantPaperAuthorization({
      experimentId: typeof body.experimentId === 'string' ? body.experimentId : undefined,
      riskTier: typeof body.riskTier === 'string' ? body.riskTier : undefined,
      consentVersion: PAPER_CONSENT_VERSION,
    })
    return sendPaperData(res, 201, { authorization })
  } catch (err) {
    return sendPaperError(req, res, err)
  }
}
