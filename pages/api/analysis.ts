import { getAnalyzedNews, getAnalyzedNewsFocus, getAnalysisStatsWithComparison, getIndustryHeatmap, getIndustryTrend, getEventThreads, getEventThreadFocus, getCompanyHeatmap, getSentimentBreakdown } from '../../lib/db';
import { aggregateSentimentRows } from '../../lib/sentiment';
import { getTodayMarketData } from '../../lib/market';
import { getLatestJobRun } from '../../lib/pipeline';
import { safeParse } from '../../lib/utils';

function clampInt(value: any, fallback: number, min: number, max: number): number {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function mapAnalysisItems(news: any[]) {
  return news.map((item: any) => ({
    ...item,
    industries: item.industries ? safeParse(item.industries) : [],
    companies: item.companies ? safeParse(item.companies) : [],
    tags: item.tags ? safeParse(item.tags) : [],
  }));
}

function nextCursorFromItems(items: any[]) {
  if (items.length !== 50) return null;
  const last = items[items.length - 1];
  return last?.analysis_id ?? last?.id ?? null;
}

/**
 * GET /api/analysis?hoursBack=24&minScore=1&trendHours=168&cursor=0
 * cursor: pagination cursor (last analysis_result.id from previous page)
 * 分页请求(cursor 为有效 id)仅返回 items + nextCursor，避免重复拉取聚合图表。
 */
export default async function handler(req: any, res: any) {
  try {
    const hoursBack = clampInt(req.query.hoursBack, 24, 1, 720);
    const trendHours = clampInt(req.query.trendHours, hoursBack, 1, 8760);
    const minScore = clampInt(req.query.minScore, 1, 1, 5);
    const cursor = clampInt(req.query.cursor, 0, 0, 9999999);
    // 关注行业(逗号分隔,归一板块名):非空时全页数据统一按行业过滤(概览/情感/热力/趋势/线索/公司/列表)
    const watchedParam = Array.isArray(req.query.watched) ? req.query.watched[0] : req.query.watched;
    const industries: string[] | null = typeof watchedParam === 'string' && watchedParam.length > 0
      ? watchedParam.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 30)
      : null;
    // 从线索/信号详情返回时带的定位目标：即使被时间窗/关注行业/分数过滤掉也要返回
    const threadParam = Array.isArray(req.query.thread) ? req.query.thread[0] : req.query.thread;
    const focusThreadId = clampInt(threadParam, 0, 0, 9999999) || null;
    const signalParam = Array.isArray(req.query.signal) ? req.query.signal[0] : req.query.signal;
    const focusSignalId = clampInt(signalParam, 0, 0, 9999999) || null;

    const isPagination = cursor > 0 && cursor < 9999999;

    if (isPagination) {
      const news = await getAnalyzedNews({ minScore, hoursBack, limit: 50, cursor, industries });
      const items = mapAnalysisItems(news);
      res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=60');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(200).json({
        items,
        nextCursor: nextCursorFromItems(items),
      });
    }

    const [news, focusNews, statsComparison, heatmap, trend, threads, threadsStatus, focusThread, companyHeatmap, marketToday, sentimentRows] = await Promise.all([
      getAnalyzedNews({ minScore, hoursBack, limit: 50, cursor, industries }),
      getAnalyzedNewsFocus(focusSignalId),
      getAnalysisStatsWithComparison(hoursBack, hoursBack, industries),
      getIndustryHeatmap(hoursBack, industries),
      getIndustryTrend(trendHours, industries),
      getEventThreads(hoursBack, 200, industries),
      getLatestJobRun('event-threads'),
      getEventThreadFocus(focusThreadId),
      getCompanyHeatmap(hoursBack, industries),
      getTodayMarketData(8),
      getSentimentBreakdown(hoursBack, industries),
    ]);

    const stats = {
      ...statsComparison.current,
      previous: statsComparison.previous,
    };

    const items = mapAnalysisItems(news);
    // 定位目标单列返回：混进 items 会让分页游标、概览统计和高分提醒都算进窗口外的旧信号。
    const focusSignal = focusNews ? mapAnalysisItems([focusNews])[0] : null;
    const sentimentBreakdown = aggregateSentimentRows(sentimentRows);

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=300');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).json({
      items,
      focusSignal,
      focusThread,
      stats,
      heatmap,
      trend,
      threads,
      threadsStatus,
      nextCursor: nextCursorFromItems(items),
      sentimentBreakdown,
      companyHeatmap,
      marketToday,
    });
  } catch (error) {
    console.error('Analysis API error:', error);
    res.status(500).json({ error: 'Failed to fetch analysis' });
  }
}
