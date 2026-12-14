import type { NextApiRequest, NextApiResponse } from 'next'
import { ensureMethod, ensureSameOrigin, sendError } from '../../../../../lib/cockpit/api'
import { bodyObject, sendPaperData, sendPaperError } from '../../../../../lib/paper/api'
import { PAPER_CONSENT_VERSION } from '../../../../../lib/paper/consent'
import { resetPaperExperiment } from '../../../../../lib/paper/experiment'
import { isPaperRiskTier } from '../../../../../lib/paper/policy'

/** POST /api/paper/experiments/:id/reset —— 关闭旧实验并原子创建 -v2 实验。 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['POST'])) return
  try {
    if (!ensureSameOrigin(req)) return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    const id = typeof req.query.id === 'string' ? req.query.id : ''
    if (!id) return sendError(req, res, 400, 'INVALID_INPUT', '缺少实验 id')
    const body = bodyObject(req.body)
    if (body.riskTier !== undefined && !isPaperRiskTier(body.riskTier)) {
      return sendError(req, res, 400, 'INVALID_INPUT', '风险档位只能是 standard 或 conservative')
    }
    if (body.consentVersion !== PAPER_CONSENT_VERSION) {
      return sendError(req, res, 400, 'INVALID_INPUT', '授权说明已更新，请刷新页面后重新确认')
    }
    const result = await resetPaperExperiment({
      experimentId: id,
      name: typeof body.name === 'string' ? body.name : undefined,
      initialCashCents: body.initialCashCents == null ? undefined : Number(body.initialCashCents),
      riskTier: isPaperRiskTier(body.riskTier) ? body.riskTier : undefined,
      consentVersion: PAPER_CONSENT_VERSION,
      adoptLatestPolicy: body.adoptLatestPolicy === true,
    })
    return sendPaperData(res, 200, result)
  } catch (err) {
    return sendPaperError(req, res, err)
  }
}
