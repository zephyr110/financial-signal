import { getEventThreadById } from '../../../lib/db';
import { getThreadMarketContext } from '../../../lib/market';

/**
 * GET /api/thread/[id] — 事件线索详情（成员信号 + 市场上下文）
 * P2.4：响应含 market（涉及行业最近交易日涨跌）、marketTradeDate 与 backtest（行业近 30 天回测），
 * 支撑「市场反应」叙事段。
 */
export default async function handler(req: any, res: any) {
  const id = Number(req.query.id);

  if (!Number.isFinite(id) || id < 1) {
    return res.status(400).json({ error: 'Invalid thread ID' });
  }

  try {
    const thread = await getEventThreadById(id);

    if (!thread) {
      return res.status(404).json({ error: '事件线索不存在' });
    }

    const context = await getThreadMarketContext(thread.industries);

    // 详情页挂载后会 no-store 补拉；CDN 缓存再留一小时只会让兜底也读到旧值。
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=300');
    res.status(200).json({
      ...thread,
      market: context.market,
      marketTradeDate: context.marketTradeDate,
      backtest: context.backtest,
    });
  } catch (error) {
    console.error(`[api/thread/${id}] Error:`, error);
    res.status(500).json({ error: 'Failed to fetch event thread' });
  }
}
