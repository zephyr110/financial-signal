import type { NextApiRequest, NextApiResponse } from 'next'
import { ensureMethod, sendData, sendError } from '../../../lib/cockpit/api'
import { getRealtimeQuote } from '../../../lib/desk/repo'

const SHANGHAI_INDEX = '000001.SH'

/** 今日面板的盘中快照轮询端点；只读库里的最新一条，不在这里发网络请求。 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET'])) return
  try {
    const quote = await getRealtimeQuote(SHANGHAI_INDEX)
    // 卡片只消费 data；30 秒轮询不必每轮再查 source_registry 拼 meta。
    return sendData(res, quote)
  } catch (err) {
    console.error('[cockpit/live-index]', err instanceof Error ? err.message : err)
    return sendError(req, res, 500, 'LIVE_INDEX_FAILED', '读取上证指数快照失败')
  }
}
