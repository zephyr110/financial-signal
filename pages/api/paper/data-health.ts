import type { NextApiRequest, NextApiResponse } from 'next'
import { ensureMethod } from '../../../lib/cockpit/api'
import { sendPaperData, sendPaperError } from '../../../lib/paper/api'
import { buildPaperDataHealth } from '../../../lib/ops/health'

/** GET /api/paper/data-health —— 调度器心跳、dead-man、备份/演练、快照、任务与对账的只读汇总。 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET'])) return
  try {
    const data = await buildPaperDataHealth()
    return sendPaperData(res, 200, data)
  } catch (err) {
    return sendPaperError(req, res, err)
  }
}
