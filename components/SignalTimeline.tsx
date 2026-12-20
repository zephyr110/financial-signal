import { useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import EmptyData from "@/components/EmptyData";
import { cn } from "@/lib/utils";
import AnalysisNewsCard from './AnalysisNewsCard';

interface Props {
  items: any[];
  hasMore?: boolean;
  loading?: boolean;
  onLoadMore?: () => void;
  emptyMessage?: ReactNode;
  emptyAction?: ReactNode;
  focusSignalId?: string | null;
}

export default function SignalTimeline({ items, hasMore, loading, onLoadMore, emptyMessage, emptyAction, focusSignalId }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const readyRef = useRef(true);
  const itemCountRef = useRef(items?.length ?? 0);
  const itemCount = items?.length ?? 0;
  const [locatedId, setLocatedId] = useState<string | null>(null);

  const focusDoneRef = useRef<string | null>(null);
  const focusTimersRef = useRef<number[]>([]);

  // 追加成功就重新武装；加载失败时列表长度不变，不能原地反复重试。
  useEffect(() => {
    if (itemCount > itemCountRef.current) readyRef.current = true;
    itemCountRef.current = itemCount;
  }, [itemCount]);

  // 从信号详情返回时定位对应小卡；目标可能随定位请求晚一拍才进列表，所以依赖 items 重试。
  useEffect(() => {
    if (!focusSignalId) {
      focusDoneRef.current = null;
      return;
    }
    if (focusDoneRef.current === focusSignalId) return;
    const root = scrollRef.current;
    if (!root) return;
    const target = Array.from(root.querySelectorAll<HTMLElement>("[data-signal-id]")).find(
      (el) => el.dataset.signalId === focusSignalId,
    );
    if (!target) return;

    focusDoneRef.current = focusSignalId;
    setLocatedId(focusSignalId);
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const scrollTimer = window.setTimeout(() => {
      target.scrollIntoView({
        behavior: reduceMotion ? "auto" : "smooth",
        block: "center",
      });
    }, 80);
    const highlightTimer = window.setTimeout(() => setLocatedId(null), 2600);
    focusTimersRef.current = [...focusTimersRef.current, scrollTimer, highlightTimer];
  }, [focusSignalId, items]);

  useEffect(
    () => () => {
      focusTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    },
    [],
  );

  useEffect(() => {
    if (!hasMore || loading || !onLoadMore) return;
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) {
          // 离开底部后重新武装，下次滚回才允许再取一页
          readyRef.current = true;
          return;
        }
        if (!readyRef.current) return;
        readyRef.current = false;
        onLoadMore();
      },
      // 提前一屏取数据，滚到底部时列表已接上
      { root, rootMargin: "0px 0px 240px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loading, onLoadMore]);

  if (!items || items.length === 0) {
    return (
      <div className="bg-card border rounded-card p-panel mb-section">
        <EmptyData
          message={emptyMessage ?? "暂无信号数据，等待新闻归档和分析完成…"}
          action={emptyAction}
          className="min-h-[240px]"
        />
      </div>
    );
  }

  return (
    <div className="bg-card border rounded-card p-panel mb-section">
      {/* 内边距给卡片 ring 留出绘制空间，也避免滚动条压住卡片右边 */}
      <div
        ref={scrollRef}
        className="max-h-[min(70vh,40rem)] overflow-y-auto overscroll-contain p-1.5 pr-3 [scrollbar-gutter:stable]"
      >
        <ul className="space-y-2.5 list-none">
          {items.map((item) => {
            const signalId = item.analysis_id != null ? String(item.analysis_id) : undefined;
            return (
              <li
                key={item.id}
                data-signal-id={signalId}
                data-located={locatedId != null && locatedId === signalId ? "true" : undefined}
                className={cn(
                  "rounded-card transition-shadow duration-500",
                  locatedId != null && locatedId === signalId && "ring-2 ring-primary/40",
                )}
              >
                <AnalysisNewsCard item={item} />
              </li>
            );
          })}
        </ul>

        {hasMore && <div ref={sentinelRef} className="h-px w-full" aria-hidden="true" />}
        {loading && (
          <div
            role="status"
            className="flex items-center justify-center gap-1.5 pt-4 pb-2 text-xs text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            加载中…
          </div>
        )}
      </div>
    </div>
  );
}
