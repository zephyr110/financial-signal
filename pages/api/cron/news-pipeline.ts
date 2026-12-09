import { assertCronAuth } from '../../../lib/cronAuth';
import { enqueueNewsPipeline } from '../../../lib/cockpit/news-pipeline';

/**
 * 新闻管线唯一入口：入队与 dev 内置调度器相同的 news_pipeline 串行任务。
 * 桌面端每轮只调这个端点，抓取→分析→深挖→事件线索在服务端按原逻辑执行，
 * 不再按阶段发独立 HTTP 请求（LLM 长阶段会超时并造成阶段竞态）。
 * ?force=1 供手动抓取：跳过 30 分钟桶幂等，立即补跑一轮。
 */
export default async function handler(req, res) {
  if (!await assertCronAuth(req, res)) return;
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const force = req.query.force === '1';
    const task = await enqueueNewsPipeline(new Date(), { force });
    res.status(202).json({ ok: true, force, task });
  } catch (error) {
    console.error('[cron/news-pipeline] Error:', error);
    res.status(500).json({ error: 'News pipeline enqueue failed' });
  }
}
