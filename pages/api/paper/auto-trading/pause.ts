import type { NextApiRequest, NextApiResponse } from 'next'
import { ensureMethod, ensureSameOrigin, sendError } from '../../../../lib/cockpit/api'
import { bodyObject, sendPaperData, sendPaperError } from '../../../../lib/paper/api'
import { pausePaperExperiment } from '../../../../lib/paper/experiment'
import { getCurrentPaperExperiment, listPaperAccounts } from '../../../../lib/paper/repo'

/**
 * POST /api/paper/auto-trading/pause —— 暂停总开关：
 * 吊销授权、停止新计划与新委托、撤销未截止委托；持仓与估值照常。
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['POST'])) return
  try {
    if (!ensureSameOrigin(req)) return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    const experiment = await getCurrentPaperExperiment()
    if (!experiment) return sendError(req, res, 404, 'NOT_FOUND', '还没有进行中的实验')
    const body = bodyObject(req.body)
    const paused = await pausePaperExperiment({
      experimentId: experiment.id,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    })
    return sendPaperData(res, 200, {
      experiment: paused,
      accounts: await listPaperAccounts(paused.id),
      canceledOrders: paused.canceledOrders,
      revokedAuthorizations: paused.revokedAuthorizations,
    })
  } catch (err) {
    return sendPaperError(req, res, err)
  }
}
