import type { NextApiRequest, NextApiResponse } from 'next'
import { ensureMethod, sendData, sendError } from '../../../lib/cockpit/api'
import { LIVE_INDEX_CODES } from '../../../lib/cockpit/live-indices'
import { liveQuotesAvailable } from '../../../lib/cockpit/live-mode'
import { getRealtimeQuote } from '../../../lib/desk/repo'
import type { RealtimeQuoteView } from '../../../lib/desk/types'

/** 今日面板的盘中快照轮询端点；只读库里的最新一条，不在这里发网络请求。 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET'])) return
  try {
    // 没有调度器写入的部署（Vercel/远端库）读不到新快照，直接给空数组省掉查询。
    if (!(await liveQuotesAvailable())) return sendData(res, [])
    // 单只指数缺失不能让整张卡 500，逐只兜底；今日页 GSSP 也是同样口径。
    const quotes = await Promise.all(
      LIVE_INDEX_CODES.map((code) => getRealtimeQuote(code).catch(() => null)),
    )
    // 卡片只消费 data；30 秒轮询不必每轮再查 source_registry 拼 meta。
    return sendData(res, quotes.filter((quote): quote is RealtimeQuoteView => quote != null))
  } catch (err) {
    console.error('[cockpit/live-index]', err instanceof Error ? err.message : err)
    return sendError(req, res, 500, 'LIVE_INDEX_FAILED', '读取指数快照失败')
  }
}
