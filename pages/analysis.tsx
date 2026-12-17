import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { ArrowLeft, Loader2, Newspaper } from "lucide-react";
import AnalysisOverview from "../components/AnalysisOverview";
import ScoreFilter from "../components/ScoreFilter";
import IndustryBarChart from "../components/IndustryBarChart";
import CompanyHeatmap from "../components/CompanyHeatmap";
import IndustryTrendChart from "../components/IndustryTrendChart";
import SentimentChart from "../components/SentimentChart";
import EventThreadList, { type EventThreadRunStatus } from "../components/EventThreadList";
import BacktestPanel from "../components/BacktestPanel";
import TimeRangeFilter from "../components/TimeRangeFilter";
import ClientOnly from "../components/ClientOnly";
import SignalAlert from "../components/SignalAlert";
import SignalTimeline from "../components/SignalTimeline";
import IndustrySelector from "../components/IndustrySelector";
import AppShell from "../components/app-shell";
import { TopbarIngestButton, TopbarRefreshButton } from "../components/app-topbar";
import { TodayTabs } from "../components/TodayTabs";
import SectionNavGroup from "../components/SectionNavGroup";
import ErrorBanner from "../components/ErrorBanner";
import { Button } from "../components/ui/button";
import SearchBar from "../components/SearchBar";
import SignalSearchResults from "../components/SignalSearchResults";
import WatchlistPanel from "../components/WatchlistPanel";
import { getAnalyzedNews, getAnalysisStats, getIndustryHeatmap, getIndustryTrend, getEventThreads, getCompanyHeatmap, getSentimentBreakdown } from "../lib/db";
import { getLatestJobRun } from "../lib/pipeline";
import { getTodayMarketData } from "../lib/market";
import { formatDate } from "../lib/format";
import { aggregateSentimentRows } from "@/lib/sentiment";
import { useWatchedIndustries } from "../lib/useWatchedIndustries";
import { industryDisplayName } from "@/lib/constants";
import { computeSentimentBreakdown } from "@/lib/sentiment";
import { safeParse } from "../lib/utils";
import { CONTENT_GUTTER } from "@/lib/layout-classes";
import { http } from "@/lib/http/client";
import { isRemoteDbConfigured } from "../lib/db-config";

// 本地库读取代价低：可见时静默对齐已生成的数据；只读接口，不触发任何 LLM 调用。
const ANALYSIS_AUTO_REFRESH_MS = 30_000;
// Turso 远端按读取行数计费：Web 端对齐间隔放宽到 5 分钟（与服务端 s-maxage 一致），
// 桌面端继续跑本地库，保持 30 秒的即时性。
const ANALYSIS_AUTO_REFRESH_MS_REMOTE = 300_000;

function applyFilters(allItems, cardFilter, scoreFilter, maxScore) {
  let filtered = allItems;
  if (cardFilter === 'significant') {
    filtered = filtered.filter(item => item.signal_score === 4);
  } else if (cardFilter === 'critical') {
    filtered = filtered.filter(item => item.signal_score === 5);
  } else if (cardFilter === 'max') {
    filtered = filtered.filter(item => item.signal_score === maxScore);
  }
  if (scoreFilter) {
    filtered = filtered.filter(item => item.signal_score === scoreFilter);
  }
  return filtered;
}

// 行业名展示归一:LLM 标注名 → 板块名,保证热力图/选择器/趋势/时间线/回测同屏同一词汇
function normSignalItems(list: any[] | null | undefined): any[] {
  return (list || []).map((item) => ({
    ...item,
    industries: (Array.isArray(item.industries) ? item.industries : []).map(industryDisplayName),
    companies: Array.isArray(item.companies) ? item.companies : [],
  }));
}

// API 已解析过的字段会以数组返回；safeParse 只处理原始 JSON 字符串。
function asList(value: unknown): any[] {
  return Array.isArray(value) ? value : safeParse(value as string);
}

function parseAnalysisItems(list: any[] | null | undefined): any[] {
  return normSignalItems((list || []).map((item) => ({
    ...item,
    industries: asList(item.industries),
    companies: asList(item.companies),
    tags: asList(item.tags),
  })));
}

function normHeatmapRows(rows: any[] | null | undefined): {
  industry: string;
  signalCount: number;
  avgScore: number;
  positive: number;
  negative: number;
}[] {
  const m = new Map<string, { signalCount: number; scoreSum: number; positive: number; negative: number }>();
  for (const h of rows || []) {
    const k = industryDisplayName(h.industry);
    const count = Number(h.signalCount) || 0;
    const row = m.get(k) || { signalCount: 0, scoreSum: 0, positive: 0, negative: 0 };
    row.signalCount += count;
    // 同一展示名可能由多个 LLM 原始名合并，均分按信号数加权
    row.scoreSum += (Number(h.avgScore) || 0) * count;
    row.positive += Number(h.positive) || 0;
    row.negative += Number(h.negative) || 0;
    m.set(k, row);
  }
  return Array.from(m.entries())
    .map(([industry, row]) => ({
      industry,
      signalCount: row.signalCount,
      avgScore: row.signalCount > 0 ? Math.round((row.scoreSum / row.signalCount) * 10) / 10 : 0,
      positive: row.positive,
      negative: row.negative,
    }))
    .sort((a, b) => b.signalCount - a.signalCount);
}

function normTrendRows(rows: any[] | null | undefined): Record<string, unknown>[] {
  return (rows || []).map((row) => {
    const merged: Record<string, number> = {};
    for (const [k, v] of Object.entries(row)) {
      if (k === "time") continue;
      const dk = industryDisplayName(k);
      merged[dk] = (merged[dk] || 0) + (typeof v === "number" ? v : 0);
    }
    // 只输出 time + 归一后的行业键:保留原始键会造成同行业双系列/重复计数
    return { time: row.time, ...merged };
  });
}

export default function Analysis({
  stats: ssgStats,
  items: ssgItems,
  heatmap: ssgHeatmap,
  trend: ssgTrend,
  threads: ssgThreads,
  threadsStatus: ssgThreadsStatus,
  companyHeatmap: ssgCompanyHeatmap,
  sentimentBreakdown: ssgSentimentBreakdown,
  marketToday: ssgMarketToday,
  error: ssgError,
  dataMode,
}) {
  const autoRefreshMs = dataMode === "remote" ? ANALYSIS_AUTO_REFRESH_MS_REMOTE : ANALYSIS_AUTO_REFRESH_MS;
  const router = useRouter();
  const [items, setItems] = useState(() => normSignalItems(ssgItems));
  // 定位目标独立于列表：只用于时间线/线索定位，不参与统计、提醒与分页
  const [focusSignal, setFocusSignal] = useState<any | null>(null);
  const [focusThread, setFocusThread] = useState<any | null>(null);
  const [stats, setStats] = useState(ssgStats);
  const [heatmap, setHeatmap] = useState(ssgHeatmap || []);
  const [trend, setTrend] = useState(ssgTrend || []);
  const [threads, setThreads] = useState(ssgThreads || []);
  const [threadsStatus, setThreadsStatus] = useState<EventThreadRunStatus | null>(ssgThreadsStatus ?? null);
  const [serverSentimentBreakdown, setServerSentimentBreakdown] = useState<any[]>(ssgSentimentBreakdown || []);
  const [companyHeatmap, setCompanyHeatmap] = useState(ssgCompanyHeatmap || []);
  const [marketToday, setMarketToday] = useState<any[]>(ssgMarketToday || []);
  const [viewMode, setViewMode] = useState<"industry" | "company">("industry");
  const [error, setError] = useState(ssgError ?? null);
  const [fetching, setFetching] = useState(false);
  const [ingesting, setIngesting] = useState(false);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<number | null>(() => {
    if (!ssgItems || ssgItems.length < 50) return null;
    const last = ssgItems[ssgItems.length - 1];
    return last?.analysis_id ?? last?.id ?? null;
  });
  const [cardFilter, setCardFilter] = useState(null);
  const [scoreFilter, setScoreFilter] = useState(null);
  const [trendHours, setTrendHours] = useState(168);
  const { watched, toggle: toggleIndustry, clearAll: clearIndustries, filterByWatched } = useWatchedIndustries();
  // 归一化后的关注行业(兼容 localStorage 遗留的原始 LLM 名):全页过滤/匹配统一用它
  const watchedEff = useMemo(() => watched.map(industryDisplayName), [watched]);
  // 关注列表加载时 state 会换成内容相同的新数组；用内容键做请求依赖，
  // 避免挂载必拉的初次请求再被无意义地重发一次。
  const watchedKey = useMemo(() => watchedEff.join(","), [watchedEff]);
  // 从线索/信号详情返回时的定位目标；router.query 在 hydration 后才就绪
  const focusThreadRaw = router.query.thread;
  const focusThreadId = Array.isArray(focusThreadRaw) ? focusThreadRaw[0] : focusThreadRaw;
  const focusSignalRaw = router.query.signal;
  const focusSignalId = Array.isArray(focusSignalRaw) ? focusSignalRaw[0] : focusSignalRaw;
  const focusQuery =
    (focusThreadId ? `&thread=${encodeURIComponent(focusThreadId)}` : "") +
    (focusSignalId ? `&signal=${encodeURIComponent(focusSignalId)}` : "");

  // ── Search state ──
  const [searchQuery, setSearchQuery] = useState("");
  const [isSearchActive, setIsSearchActive] = useState(false);
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const [searchNextCursor, setSearchNextCursor] = useState<number | null>(null);
  const searchParamsRef = useRef<{ minScore: number; hoursBack: number }>({ minScore: 1, hoursBack: 168 });
  // 竞态守卫:新搜索/刷新作废在途请求与过期响应(旧响应不得覆盖新状态)
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchGenRef = useRef(0);
  const listGenRef = useRef(0);
  // 轮询与手动刷新互斥：避免自动刷新把正在看的搜索/分页状态顶掉
  const fetchingRef = useRef(false);
  const autoRefreshingRef = useRef(false);
  const loadingMoreRef = useRef(false);
  const isSearchActiveRef = useRef(false);
  useEffect(() => {
    loadingMoreRef.current = loadingMore;
    isSearchActiveRef.current = isSearchActive;
  }, [loadingMore, isSearchActive]);

  const doRefresh = useCallback(async (signal?: AbortSignal) => {
    fetchingRef.current = true;
    setFetching(true);
    setError(null);
    const gen = ++listGenRef.current;
    const watchQuery = watchedKey ? `&watched=${watchedKey}` : "";
    try {
      const data = await http.get<any>(
        `/api/analysis?hoursBack=24&trendHours=${trendHours}${watchQuery}${focusQuery}`,
        { cache: "no-store", ...(signal ? { signal } : {}) }
      );
      if (gen !== listGenRef.current) return; // 已被更新的刷新/加载取代
      setItems(parseAnalysisItems(data.items));
      setFocusSignal(data.focusSignal ? parseAnalysisItems([data.focusSignal])[0] : null);
      setFocusThread(data.focusThread ?? null);
      setStats(data.stats || {});
      setHeatmap(data.heatmap || []);
      setTrend(data.trend || []);
      setThreads(data.threads || []);
      setThreadsStatus(data.threadsStatus ?? null);
      setServerSentimentBreakdown(data.sentimentBreakdown || []);
      setCompanyHeatmap(data.companyHeatmap || []);
      setMarketToday(data.marketToday || []);
      setNextCursor(data.nextCursor || null);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      console.error("Analysis refresh failed:", e);
      setError("数据更新失败，请稍后重试");
    } finally {
      // 已被更新请求取代时不能清互斥锁，否则旧请求会放行新的并发刷新。
      if (gen === listGenRef.current) {
        fetchingRef.current = false;
        setFetching(false);
      }
    }
  }, [trendHours, watchedKey, focusQuery]);

  // 空面板时由用户显式补数据：fetch 只归档，analyze 才调用 LLM，单次最多 10 条。
  const handleIngest = useCallback(async () => {
    if (ingesting) return;
    setIngesting(true);
    setIngestError(null);
    try {
      const res = await fetch('/api/news/refresh', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await doRefresh();
      if (Number(data.analyzed) === 0) {
        setIngestError(
          Number(data.fetched) === 0
            ? '本次没有抓到新新闻；近 24 小时可能仍无信号。'
            : '抓取成功，但本次没有生成新的分析结果；请稍后重试。'
        );
      }
    } catch (e) {
      console.error('News ingest failed:', e);
      setIngestError(e instanceof Error ? e.message : '抓取或分析失败，请稍后重试');
    } finally {
      setIngesting(false);
    }
  }, [doRefresh, ingesting]);

  // SSG 快照可能已经落后（生产 ISR 最长 10 分钟）；有数据也要先对齐一次，
  // 页面不会因此闪空白（fetching 只在 items 为空时才当加载态）。
  useEffect(() => {
    const controller = new AbortController();
    doRefresh(controller.signal);
    return () => controller.abort();
  }, [doRefresh]);

  // 静默对齐：只读 /api/analysis，不触发 LLM；新信号合并到列表头部，已加载分页不截断
  const doAutoRefresh = useCallback(async () => {
    if (autoRefreshingRef.current || fetchingRef.current) return;
    autoRefreshingRef.current = true;
    const gen = listGenRef.current;
    const watchQuery = watchedKey ? `&watched=${watchedKey}` : "";
    try {
      const data = await http.get<any>(
        `/api/analysis?hoursBack=24&trendHours=${trendHours}${watchQuery}${focusQuery}`,
        { cache: "no-store" }
      );
      if (gen !== listGenRef.current) return; // 手动刷新/筛选已接管
      const fresh = parseAnalysisItems(data.items);
      setFocusSignal(data.focusSignal ? parseAnalysisItems([data.focusSignal])[0] : null);
      setFocusThread(data.focusThread ?? null);
      setItems((prev) => {
        const itemKey = (item: (typeof fresh)[number]) => item.analysis_id ?? item.id;
        const seen = new Set(prev.map(itemKey));
        // 已加载的旧行按 id 覆盖：重新分析后摘要/分数会变，只合并新增会一直显示旧结果。
        const byKey = new Map(fresh.map((item) => [itemKey(item), item]));
        let changed = false;
        const updated = prev.map((item) => {
          const next = byKey.get(itemKey(item));
          if (!next) return item;
          changed = true;
          return next;
        });
        const added = fresh.filter((item) => !seen.has(itemKey(item)));
        return added.length > 0 || changed ? [...added, ...updated] : prev;
      });
      setStats(data.stats || {});
      setHeatmap(data.heatmap || []);
      setTrend(data.trend || []);
      setThreads(data.threads || []);
      setThreadsStatus(data.threadsStatus ?? null);
      setServerSentimentBreakdown(data.sentimentBreakdown || []);
      setCompanyHeatmap(data.companyHeatmap || []);
      setMarketToday(data.marketToday || []);
    } catch {
      // 后台轮询失败保持现状，下一轮再试
    } finally {
      autoRefreshingRef.current = false;
    }
  }, [trendHours, watchedKey, focusQuery]);

  useEffect(() => {
    const refreshIfIdle = () => {
      if (document.visibilityState !== "visible") return;
      if (isSearchActiveRef.current || loadingMoreRef.current) return;
      void doAutoRefresh();
    };
    const timer = window.setInterval(refreshIfIdle, autoRefreshMs);
    // 切回标签页立即对齐，不必再等满一个轮询周期。
    document.addEventListener("visibilitychange", refreshIfIdle);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfIdle);
    };
  }, [doAutoRefresh, autoRefreshMs]);

  // Apply industry filter first, then score/card filters on top。
  // 定位目标在展示层另行动态置顶，不能进入这里：统计与提醒只应看到当前筛选范围。
  const watchedItems = useMemo(() => filterByWatched(items), [items, filterByWatched]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    const gen = listGenRef.current;
    try {
      // Score filter uses server-side filtering; card filter uses client-side
      const minScoreParam = scoreFilter || 1;
      const watchQuery =
        watchedEff.length > 0 ? `&watched=${watchedEff.join(",")}` : "";
      const url = `/api/analysis?hoursBack=24&cursor=${nextCursor}&trendHours=${trendHours}&minScore=${minScoreParam}${watchQuery}`;
      const data = await http.get<any>(url);
      if (gen !== listGenRef.current) return; // 期间发生过刷新/筛选变更,丢弃旧分页
      setItems(prev => {
        // 被定位的旧信号会置顶且 id 小于游标，翻页时会再次取到，按 analysis_id 去重
        const seen = new Set(prev.map((item) => String(item.analysis_id ?? item.id)));
        const next = parseAnalysisItems(data.items).filter(
          (item) => !seen.has(String(item.analysis_id ?? item.id)),
        );
        return [...prev, ...next];
      });
      setNextCursor(data.nextCursor || null);
    } catch (e) {
      console.error('Load more failed:', e);
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, trendHours, scoreFilter, watchedEff]);

  // ── Search handlers ──
  const handleSearch = useCallback(async (params: { query: string; minScore: number; hoursBack: number }) => {
    // 新搜索作废在途请求;代际号让迟到响应无法覆盖新搜索结果
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const gen = ++searchGenRef.current;

    searchParamsRef.current = { minScore: params.minScore, hoursBack: params.hoursBack };
    setSearchQuery(params.query);
    setIsSearchActive(true);
    setSearchLoading(true);
    setSearchResults([]);

    try {
      const url = `/api/search?q=${encodeURIComponent(params.query)}&minScore=${params.minScore}&hoursBack=${params.hoursBack}&limit=20`;
      const data = await http.get<any>(url, { signal: controller.signal });
      if (gen !== searchGenRef.current) return;
      setSearchResults(data.items || []);
      setSearchTotal(data.total || 0);
      setSearchNextCursor(data.nextCursor || null);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      console.error("Search failed:", e);
      if (gen === searchGenRef.current) {
        setSearchResults([]);
        setSearchTotal(0);
      }
    } finally {
      if (gen === searchGenRef.current) setSearchLoading(false);
    }
  }, []);

  const handleSearchLoadMore = useCallback(async () => {
    if (!searchNextCursor || searchLoadingMore || !searchQuery) return;
    setSearchLoadingMore(true);
    const gen = searchGenRef.current;
    try {
      const { minScore, hoursBack } = searchParamsRef.current;
      const url = `/api/search?q=${encodeURIComponent(searchQuery)}&minScore=${minScore}&hoursBack=${hoursBack}&cursor=${searchNextCursor}&limit=20`;
      const data = await http.get<any>(url);
      if (gen !== searchGenRef.current) return; // 新搜索已发起,丢弃旧分页
      setSearchResults((prev) => [...prev, ...(data.items || [])]);
      setSearchNextCursor(data.nextCursor || null);
    } catch (e) {
      console.error("Search load more failed:", e);
    } finally {
      setSearchLoadingMore(false);
    }
  }, [searchNextCursor, searchLoadingMore, searchQuery]);

  const handleClearSearch = useCallback(() => {
    setIsSearchActive(false);
    setSearchQuery("");
    setSearchResults([]);
    setSearchTotal(0);
    setSearchNextCursor(null);
  }, []);

  const filteredItemsBase = useMemo(
    () => applyFilters(watchedItems, cardFilter, scoreFilter, stats?.max_score || 0),
    [watchedItems, cardFilter, scoreFilter, stats?.max_score],
  );

  // 定位目标不受筛选限制，但只置顶在展示列表里，不回流到统计/提醒。
  const filteredItems = useMemo(() => {
    if (!focusSignalId) return filteredItemsBase;
    const targetId = String(focusSignalId);
    if (filteredItemsBase.some((item) => String(item.analysis_id) === targetId)) {
      return filteredItemsBase;
    }
    const target =
      (focusSignal && String(focusSignal.analysis_id) === targetId ? focusSignal : null) ??
      items.find((item) => String(item.analysis_id) === targetId);
    return target ? [target, ...filteredItemsBase] : filteredItemsBase;
  }, [filteredItemsBase, focusSignalId, focusSignal, items]);

  const hasListFilters = cardFilter != null || scoreFilter != null;

  // 默认：服务端全窗口聚合（与热力图同口径）；概览/分数筛选时：与分类占比、时间线同用 filteredItems
  const sentimentBreakdown = useMemo(() => {
    if (hasListFilters) {
      return computeSentimentBreakdown(filteredItemsBase);
    }
    if (serverSentimentBreakdown.length > 0) {
      return serverSentimentBreakdown;
    }
    return computeSentimentBreakdown(filteredItemsBase);
  }, [hasListFilters, filteredItemsBase, serverSentimentBreakdown]);

  const sentimentSampleNote = useMemo(() => {
    if (!hasListFilters) return undefined;
    const total = sentimentBreakdown.reduce(
      (s, d) => s + d.positive + d.negative + d.neutral + d.mixed,
      0,
    );
    return `当前筛选范围内 ≥3 分信号（共 ${total} 条）`;
  }, [hasListFilters, sentimentBreakdown]);

  // 展示归一:heatmap/trend 在消费处统一到板块名(LLM 原始名与行情板块名同屏一致)
  const normHeatmap = useMemo(() => normHeatmapRows(heatmap), [heatmap]);
  const normTrend = useMemo(() => normTrendRows(trend), [trend]);

  // Filter heatmap, trend, threads by watched industries(匹配用归一后的行业名)
  const filteredHeatmap = useMemo(() => {
    if (watchedEff.length === 0) return normHeatmap;
    return normHeatmap.filter(h => watchedEff.includes(h.industry));
  }, [normHeatmap, watchedEff]);

  const filteredThreads = useMemo(() => {
    const normalize = (t: any) => ({
      ...t,
      industries: Array.isArray(t.industries) ? t.industries.map(industryDisplayName) : [],
      group_industries: Array.isArray(t.group_industries) ? t.group_industries.map(industryDisplayName) : [],
    });
    const norm = (threads || []).map(normalize);
    const filtered = watchedEff.length === 0 ? norm : norm.filter(t => {
      // 折叠后代表行行业可能不含命中关注行业的重复行，用事件行业并集判断
      const inds = t.group_industries.length > 0 ? t.group_industries : t.industries;
      if (!inds || inds.length === 0) return true;
      return inds.some((ind: string) => watchedEff.includes(ind));
    });
    if (!focusThreadId) return filtered;
    const targetId = String(focusThreadId);
    if (filtered.some(t => String(t.id) === targetId)) return filtered;
    // 目标线索可能被时间窗/关注行业过滤掉，单独置顶；不进入统计与缓存。
    const target = focusThread && String(focusThread.id) === targetId
      ? normalize(focusThread)
      : norm.find(t => String(t.id) === targetId);
    return target ? [target, ...filtered] : filtered;
  }, [threads, watchedEff, focusThreadId, focusThread]);

  // Pass watched to IndustryTrendChart so it only shows watched industry lines
  const trendWatched = watchedEff.length > 0 ? watchedEff : null;

  // Derive available industries from heatmap for the selector(归一后;计数与回测一致口径)
  const availableIndustries = useMemo(() => {
    return normHeatmap.slice(0, 20).map(h => ({ industry: h.industry, signalCount: h.signalCount }));
  }, [normHeatmap]);

  const hasData = items.length > 0;

  // 内容导航：标签与右侧区块 h3 标题一致
  const navItems = useMemo(() => {
    const itemsArr: { id: string; label: string }[] = [{ id: "overview", label: "概览" }];
    if (hasData) {
      itemsArr.push({ id: "charts", label: "图表" });
      if (sentimentBreakdown.length > 0) itemsArr.push({ id: "sentiment", label: "情感分布" });
      if (trend.length >= 2) itemsArr.push({ id: "trend", label: "行业热度趋势" });
    }
    itemsArr.push({ id: "threads", label: "事件线索" });
    itemsArr.push({ id: "backtest", label: "信号有效性回测" });
    itemsArr.push({ id: "timeline", label: isSearchActive ? "搜索结果" : "信号时间线" });
    return itemsArr;
  }, [hasData, sentimentBreakdown.length, trend.length, isSearchActive]);

  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const contentScrollRef = useCallback((node: HTMLDivElement | null) => {
    setScrollRoot(node);
  }, []);

  return (
    <>
      <Head>
        <title>信号分析 · 财经信号</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="description" content="基于已入库新闻与数据的信号强度、行业与事件线索分析" />
      </Head>

      {/* 全局壳：左侧导航侧栏（页面内容分组）+ 顶栏 + 内容滚动区 */}
      <AppShell
        title="信号分析"
        scrollable={false}
        actions={
          <>
            <TopbarIngestButton onClick={handleIngest} busy={ingesting} />
            <TopbarRefreshButton onClick={doRefresh} refreshing={fetching} />
          </>
        }
        sidebarExtra={<SectionNavGroup items={navItems} scrollRoot={scrollRoot} />}
      >
        <div className="flex min-h-0 flex-1 flex-col">
          <div
            ref={contentScrollRef}
            className="min-h-0 flex-1 overflow-y-auto overscroll-none"
          >
        {/* 内容区与投研台同宽：占满侧栏右侧，水平留白一致 */}
        <div className={`w-full pb-8 ${CONTENT_GUTTER}`}>
          <header className="flex flex-col gap-2 pb-4 pt-6">
            <h1 className="sr-only">信号分析</h1>
            <TodayTabs />
            <p className="max-w-2xl text-[13px] leading-5 text-muted-foreground">
              政策、行业与公司信号，按强度与事件线索聚合
            </p>
          </header>
          <div className="flex flex-wrap items-center justify-start gap-2 pb-5">
            {/* 操作区从提醒、关注范围到检索依次排布，左对齐 */}
            <div className="flex items-center gap-2 flex-wrap">
              <SignalAlert items={watchedItems} />
              <IndustrySelector
                industries={availableIndustries}
                watched={watchedEff}
                onToggle={toggleIndustry}
                onClear={clearIndustries}
              />
              <SearchBar
                onSearch={handleSearch}
                onClear={handleClearSearch}
                loading={searchLoading}
              />
            </div>
          </div>

          <ErrorBanner message={error} />
          <ErrorBanner message={ingestError} />

          <WatchlistPanel items={items} threads={threads} heatmap={normHeatmap} />

          <div id="overview" className="scroll-mt-28">
            <h3 className="text-[15px] font-semibold text-foreground mb-3">概览</h3>
            <AnalysisOverview
              stats={stats}
              items={watchedItems}
              loading={fetching && items.length === 0}
              filter={cardFilter}
              onFilterChange={setCardFilter}
            />
          </div>

          {/* Charts: 2-col grid + full-width trend (client-only to avoid hydration mismatch) */}
          {hasData && (
            <ClientOnly fallback={<div className="h-40 rounded-xl bg-muted/20 animate-pulse mb-6" />}>
              <div id="charts" className="scroll-mt-28">
              <h3 className="text-[15px] font-semibold text-foreground mb-3">图表</h3>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
                <div className="bg-card border rounded-xl p-4 sm:p-5">
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-[15px] font-semibold text-foreground">
                      {viewMode === "industry" ? "行业信号分布" : "公司提及热度"}
                    </h3>
                    <div className="flex items-center rounded-lg border text-xs overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setViewMode("industry")}
                        className={`px-2 py-1 transition-colors ${
                          viewMode === "industry"
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        行业
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode("company")}
                        className={`px-2 py-1 transition-colors ${
                          viewMode === "company"
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        公司
                      </button>
                    </div>
                  </div>
                  {viewMode === "industry" ? (
                    <IndustryBarChart
                      data={filteredHeatmap}
                      emptyMessage={
                        watchedEff.length > 0 ? "关注的行业暂无 ≥3 分信号" : undefined
                      }
                      onIndustryClick={toggleIndustry}
                    />
                  ) : (
                    <CompanyHeatmap data={companyHeatmap} />
                  )}
                  {/* 当日板块行情对照（A股惯例：红涨绿跌） */}
                  {viewMode === "industry" && marketToday.length > 0 && (
                    <div className="mt-3 pt-3 border-t border-border">
                      <div className="flex items-center justify-between mb-1.5">
                        {/* 数据为 MAX(trade_date)(非交易日/未刷新时是上一交易日),如实标注避免「今日」误导 */}
                        <span className="text-xs text-muted-foreground">板块涨跌</span>
                        <span className="text-xs text-muted-foreground">
                          {marketToday[0]?.trade_date
                            ? `最近交易日 ${formatDate(marketToday[0].trade_date)} 收盘`
                            : "最近交易日收盘"}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1">
                        {marketToday.map((m: any) => {
                          const raw = m.change_pct;
                          const hasPct = raw != null && Number.isFinite(Number(raw));
                          const pct = Number(raw);
                          return (
                            <span key={m.name} className="text-xs flex items-center gap-1">
                              <span className="text-muted-foreground">{m.name}</span>
                              <span
                                className={
                                  hasPct && pct >= 0
                                    ? "text-red-600 dark:text-red-400"
                                    : "text-emerald-600 dark:text-emerald-400"
                                }
                              >
                                {hasPct ? `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : "—"}
                              </span>
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
                {sentimentBreakdown.length > 0 && (
                  <div id="sentiment" className="scroll-mt-28 bg-card border rounded-xl p-4 sm:p-5">
                    <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                      <h3 className="text-[15px] font-semibold text-foreground">情感分布</h3>
                      <span className="text-[11px] text-muted-foreground">按信号分类</span>
                    </div>
                    <p className="text-xs text-muted-foreground mb-3">
                      按信号分类看多空构成；分类下方为样本量。
                    </p>
                    <SentimentChart data={sentimentBreakdown} sampleNote={sentimentSampleNote} />
                  </div>
                )}
              </div>
              </div>

              {trend.length >= 2 && (
                <div id="trend" className="scroll-mt-28">
                  <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
                    <h3 className="text-[15px] font-semibold text-foreground">
                      行业热度趋势
                    </h3>
                    <TimeRangeFilter value={trendHours} onChange={setTrendHours} />
                  </div>
                  <div className="bg-card border rounded-xl p-4 sm:p-5 mb-6">
                    <IndustryTrendChart data={normTrend} watched={trendWatched} />
                  </div>
                </div>
              )}

            </ClientOnly>
          )}

          <div id="threads" className="scroll-mt-28">
            <h3 className="text-[15px] font-semibold text-foreground mb-3">
              事件线索
            </h3>
            <p className="text-xs text-muted-foreground mb-3">
              基于近24小时高信号新闻生成
            </p>
            <EventThreadList
              threads={filteredThreads}
              focusThreadId={focusThreadId}
              status={threadsStatus}
              filterActive={watchedEff.length > 0}
            />
          </div>

          <div id="backtest" className="scroll-mt-28">
            <h3 className="text-[15px] font-semibold text-foreground mb-3">
              信号有效性回测
            </h3>
            <p className="text-xs text-muted-foreground mb-3">
              信号出现后行业指数后续涨跌幅 · 近 30 天 · 命中率 = 看多信号次日板块上涨/看空信号次日下跌占比(中性/混合事件不计入)
            </p>
            <BacktestPanel />
          </div>

          <div id="timeline" className="scroll-mt-28">
          {isSearchActive ? (
            <div className="mb-6">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-[15px] font-semibold text-foreground">
                  搜索结果
                </h3>
                <button
                  type="button"
                  onClick={handleClearSearch}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  返回时间线
                </button>
              </div>
              <SignalSearchResults
                results={searchResults}
                total={searchTotal}
                loading={searchLoading}
                query={searchQuery}
                hasMore={!!searchNextCursor}
                onLoadMore={handleSearchLoadMore}
                loadingMore={searchLoadingMore}
              />
            </div>
          ) : (
            <>
              <ScoreFilter value={scoreFilter} onChange={setScoreFilter} />

              <h3 className="text-[15px] font-semibold text-foreground mb-3">
                信号时间线 {filteredItems.length > 0 && `(${filteredItems.length})`}
              </h3>
              <SignalTimeline
                items={filteredItems}
                focusSignalId={focusSignalId}
                hasMore={!!nextCursor}
                loading={loadingMore}
                onLoadMore={loadMore}
                emptyMessage={
                  items.length === 0
                    ? "最近 24 小时还没有已分析的信号。本地 Web 不会自动抓取新闻，点下方按钮抓取并分析。"
                    : undefined
                }
                emptyAction={
                  items.length === 0 ? (
                    <Button
                      type="button"
                      size="sm"
                      onClick={handleIngest}
                      disabled={ingesting}
                    >
                      {ingesting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Newspaper className="h-4 w-4" />
                      )}
                      {ingesting ? "抓取分析中…" : "抓取最新新闻并分析"}
                    </Button>
                  ) : undefined
                }
              />
            </>
          )}
          </div>
        </div>
          </div>

          {/* 页脚：固定在视口底部 */}
          <div className={`shrink-0 bg-background py-3 flex items-center justify-between flex-wrap gap-2 ${CONTENT_GUTTER}`}>
            <p className="text-xs text-muted-foreground">
              分析仅作为信息准备，不构成投资建议
            </p>
            <Link
              href="/analytics/value"
              className="text-xs text-muted-foreground hover:text-primary transition-colors"
            >
              价值验证报告
            </Link>
          </div>
        </div>
      </AppShell>
    </>
  );
}

export async function getStaticProps() {
  // 远端库（Vercel）ISR 再生成次数受套餐与读取计费约束：放长 revalidate 并让客户端降频。
  const remote = isRemoteDbConfigured();
  const dataMode = remote ? "remote" : "local";
  try {
    const [news, stats, heatmap, trend, threads, threadsStatus, companyHeatmap, sentimentRows, marketToday] = await Promise.all([
      getAnalyzedNews({ minScore: 1, hoursBack: 24, limit: 50 }),
      getAnalysisStats(24),
      getIndustryHeatmap(24),
      getIndustryTrend(168),
      getEventThreads(24, 200),
      getLatestJobRun('event-threads'),
      getCompanyHeatmap(24),
      getSentimentBreakdown(24),
      getTodayMarketData(8),
    ]);
    const items = news.map((item) => {
      // 时间线要显示一行原文摘要，保留 content；只剥掉详情页才用的深度分析
      const { deep_analysis, ...light } = item;
      return {
        ...light,
        industries: light.industries ? safeParse(light.industries) : [],
        companies: light.companies ? safeParse(light.companies) : [],
        tags: light.tags ? safeParse(light.tags) : [],
      };
    });
    return {
      props: {
        stats: stats || { total_signals: 0, significant_count: 0, max_score: 0, critical_count: 0 },
        items: items || [],
        heatmap: heatmap || [],
        trend: trend || [],
        threads: threads || [],
        threadsStatus: threadsStatus || null,
        error: null,
        companyHeatmap: companyHeatmap || [],
        sentimentBreakdown: aggregateSentimentRows(sentimentRows),
        marketToday: marketToday || [],
        dataMode,
      },
      revalidate: remote ? 1800 : 600,
    };
  } catch (e) {
    console.error("Analysis getStaticProps error:", e);
    return {
      props: {
        stats: { total_signals: 0, significant_count: 0, max_score: 0, critical_count: 0 },
        items: [],
        heatmap: [],
        trend: [],
        threads: [],
        threadsStatus: null,
        error: "暂时无法获取分析数据，请稍后刷新",
        companyHeatmap: [],
        sentimentBreakdown: [],
        marketToday: [],
        dataMode,
      },
      revalidate: 60,
    };
  }
}
