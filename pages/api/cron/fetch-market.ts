import { fetchMarketData, saveMarketData, runBacktest, marketCloseAt } from '../../../lib/market';
import { assertCronAuth } from '../../../lib/cronAuth';
import {
  defaultBatchId,
  withPipelineRun,
  isJobFreshSince,
  isJobBackingOff,
} from '../../../lib/pipeline';
import { isChinaMarketOpen } from '../../../lib/china-calendar';
import { todayShanghai } from '../../../lib/cockpit/format';
import { shanghaiClock } from '../../../lib/cockpit/market-hours';

/** 上游故障后的退避窗口；调度器每 15 分钟一轮，没有它失败会堆成每轮一次。 */
const FETCH_BACKOFF_MS = 30 * 60 * 1000;

/**
 * Phase 4: Fetch market data + run backtest.
 * GET /api/cron/fetch-market?batch=<optional>&force=1
 *
 * 收盘门槛：saveMarketData 把抓到的价格写成当天日线，15:05 前是盘中价。
 * 桌面调度器整天每 15 分钟调一次，没有门槛会把上午的价当成收盘价写死。
 * force 只绕过当日新鲜度与失败退避，不绕收盘门槛——盘中写入本身就是错的。
 *
 * 节流：回测是全量重建（30 天窗口 × 全市场指数，单次数万行读取）。
 * 只认“当日收盘后”的成功，而不是滚动 6h：上午的成功不能挡住收盘后的修正。
 * 失败后 30 分钟内不再重试，避免上游（东财 push2）不可达时每轮堆一条失败。
 * 周末、法定节假日与调休补班日不跑行情；新闻/政策分析走独立 cron，不受影响。
 */
export default async function handler(req, res) {
  if (!await assertCronAuth(req, res)) return;

  try {
    const force = req.query.force === '1';
    const tradeDate = todayShanghai();
    if (!await isChinaMarketOpen(tradeDate)) {
      return res.status(200).json({ ok: true, skipped: 'not_trading_day', tradeDate });
    }
    if (shanghaiClock().minutes < 15 * 60 + 5) {
      return res.status(200).json({ ok: true, skipped: 'before_close', tradeDate });
    }
    if (!force) {
      if (await isJobFreshSince('fetch-market', marketCloseAt(tradeDate))) {
        return res.status(200).json({ ok: true, skipped: 'fresh (after close)', tradeDate });
      }
      if (await isJobBackingOff('fetch-market', FETCH_BACKOFF_MS)) {
        return res.status(200).json({ ok: true, skipped: 'backoff', tradeDate });
      }
    }
    const batchId = typeof req.query.batch === 'string' ? req.query.batch : defaultBatchId();
    const result = await withPipelineRun(
      'fetch-market',
      batchId,
      async () => {
        const rows = await fetchMarketData();
        const saved = await saveMarketData(rows);
        // 全部失败时是 0 行；先短路再做全量回测，别为一次上游故障白跑 30 天重建
        // （失败不记成功，恢复后会重新抓）
        if (saved === 0) throw new Error('no market rows fetched (upstream unavailable)');
        const btResult = await runBacktest();
        return { market_rows: saved, backtest_pairs: btResult.pairs };
      },
      (r) => r.market_rows + r.backtest_pairs
    );
    res.status(200).json({ ok: true, ...result });
  } catch (error) {
    console.error('[cron/fetch-market] Error:', error);
    res.status(500).json({ error: 'Market data fetch failed' });
  }
}
