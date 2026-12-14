import type { NextApiRequest, NextApiResponse } from 'next'
import { ensureMethod, ensureSameOrigin, sendError } from '../../../../lib/cockpit/api'
import { bodyObject, sendPaperData, sendPaperError } from '../../../../lib/paper/api'
import { PAPER_CONSENT_VERSION } from '../../../../lib/paper/consent'
import { startPaperExperiment } from '../../../../lib/paper/experiment'
import { getCurrentPaperExperiment, listPaperAccounts } from '../../../../lib/paper/repo'

/**
 * POST /api/paper/auto-trading/resume —— 恢复总开关：
 * 等于对本金与档位重新授权；政策哈希锁定在实验上，不能借恢复放宽风控。
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['POST'])) return
  try {
    if (!ensureSameOrigin(req)) return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    const current = await getCurrentPaperExperiment()
    if (!current) return sendError(req, res, 404, 'NOT_FOUND', '还没有进行中的实验')
    const body = bodyObject(req.body)
    if (body.consentVersion !== PAPER_CONSENT_VERSION) {
      return sendError(req, res, 400, 'INVALID_INPUT', '授权说明已更新，请刷新页面后重新确认')
    }
    const experiment = await startPaperExperiment({
      experimentId: current.id,
      consentVersion: PAPER_CONSENT_VERSION,
    })
    return sendPaperData(res, 200, {
      experiment,
      accounts: await listPaperAccounts(experiment.id),
    })
  } catch (err) {
    return sendPaperError(req, res, err)
  }
}
