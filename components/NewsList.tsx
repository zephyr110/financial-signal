import { useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import NewsCard from "./NewsCard";
import { cn } from "@/lib/utils";
import { dateKeyFromItem, formatDayLabel } from "@/lib/format";
import { http, HttpError } from "@/lib/http/client";

function groupByDate(items: any[]) {
  const map = new Map<string, any[]>();
  for (const item of items) {
    const key = dateKeyFromItem(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(item);
  }
  return Array.from(map.entries()).map(([date, dayItems]) => ({ date, items: dayItems }));
}

interface Props {
  todayItems: any[];
  pastDates: string[];
  /** 当日快讯总数；大于已加载条数时提示列表被截断。 */
  todayTotal?: number;
  /** 当日日期；实时补数据可能把多天条目混进 todayItems，计数只给当天分组用。 */
  today?: string | null;
}

export default function NewsList({ todayItems, pastDates, todayTotal, today }: Props) {
  // Past date states: { [date]: { loading: bool, items: any[], total?: number } }
  const [todayCollapsed, setTodayCollapsed] = useState(false);

  const [pastState, setPastState] = useState<Record<string, { loading: boolean; items: any[]; total?: number }>>({});

  // All past dates collapsed by default
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const d of pastDates) init[d] = true;
    return init;
  });

  const todayGroups = groupByDate(todayItems || []);

  const toggleDate = async (date: string) => {
    const isCollapsed = collapsed[date];

    if (isCollapsed && !pastState[date]) {
      // First expand — fetch data for this date
      setCollapsed(prev => ({ ...prev, [date]: false }));
      setPastState(prev => ({ ...prev, [date]: { loading: true, items: [] } }));
      try {
        const data = await http.get<{ items?: any[]; total?: number }>(`/api/news?date=${date}`);
        setPastState(prev => ({
          ...prev,
          [date]: { loading: false, items: data.items || [], total: data.total },
        }));
      } catch (error) {
        setPastState(prev => ({ ...prev, [date]: { loading: false, items: [] } }));
        // 服务端有响应时保持展开；仅网络失败才收起，便于下次重试
        if (!(error instanceof HttpError)) setCollapsed(prev => ({ ...prev, [date]: true }));
      }
    } else {
      // Toggle collapse
      setCollapsed(prev => ({ ...prev, [date]: !prev[date] }));
    }
  };

  if (todayItems.length === 0 && pastDates.length === 0) return null;

  return (
    <div className="relative">
      <style jsx global>{`
        .news-card {
          opacity: 0;
          animation: fadeInUp 0.3s ease-out forwards;
        }
        @keyframes fadeInUp {
          from { opacity: 0; transform: translateY(8px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @media (prefers-reduced-motion: reduce) {
          .news-card { opacity: 1; animation: none; }
        }
      `}</style>

      <div className="absolute left-[7px] top-2 bottom-2 w-px bg-border" aria-hidden />

      <div className="space-y-6">
        {/* Today — toggleable, default expanded */}
        {todayGroups.map((group) => {
          const isToday = !today || group.date === today;
          const groupTotal = isToday
            ? Math.max(group.items.length, todayTotal ?? 0)
            : group.items.length;
          const groupTruncated = isToday && groupTotal > group.items.length;
          return (
          <section key={group.date} className="relative pl-6">
            <button
              type="button"
              onClick={() => setTodayCollapsed(!todayCollapsed)}
              className="flex w-full items-center gap-2 mb-3 text-left group"
              aria-expanded={!todayCollapsed}
            >
              <span
                className={cn(
                  "absolute left-0 top-1.5 h-3.5 w-3.5 rounded-full border-2 bg-background",
                  "border-primary"
                )}
                aria-hidden
              />
              <span className="text-sm font-medium text-foreground">
                {formatDayLabel(group.date)}
              </span>
              <span className="text-xs px-1.5 py-0.5 rounded-full bg-accent text-muted-foreground tabular-nums">
                {groupTotal} 条
              </span>
              <ChevronDown
                className={cn(
                  "h-4 w-4 text-muted-foreground transition-transform ml-auto",
                  todayCollapsed ? "-rotate-90" : "rotate-0"
                )}
              />
            </button>
            {groupTruncated && !todayCollapsed && (
              <p className="mb-3 text-xs text-muted-foreground">
                列表只加载最新 {group.items.length} 条，当日更早的快讯未展示。
              </p>
            )}
            {/* grid-rows 0fr→1fr：任意内容高度都能完整展开（max-h 固定值会裁剪长列表） */}
            <div
              inert={todayCollapsed || undefined}
              className={cn(
                "grid transition-all duration-300 ease-in-out",
                todayCollapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100"
              )}
            >
              {/* p-px：卡片 ring-1 画在盒子外 1px，容器 overflow-hidden 会裁掉边缘，留出呼吸位（用户反馈） */}
              <div className="overflow-hidden min-h-0 p-px">
                <ul className="space-y-4 list-none">
                  {group.items.map((item, i) => (
                    <li key={item.id ?? `${group.date}-${i}`}>
                      <NewsCard item={item} index={i} />
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </section>
          );
        })}

        {/* Past dates — collapsed, lazy load on expand */}
        {pastDates.map((date) => {
          const isCollapsed = collapsed[date];
          const state = pastState[date];
          const groups = state?.items ? groupByDate(state.items) : [];

          return (
            <section key={date} className="relative pl-6">
              <button
                type="button"
                onClick={() => toggleDate(date)}
                className="flex w-full items-center gap-2 mb-3 text-left group"
                aria-expanded={!isCollapsed}
              >
                <span
                  className={cn(
                    "absolute left-0 top-1.5 h-3.5 w-3.5 rounded-full border-2 bg-background",
                    "border-muted-foreground/40"
                  )}
                  aria-hidden
                />
                <span className="text-sm font-medium text-foreground">
                  {formatDayLabel(date)}
                </span>
                {state?.loading ? (
                  <Loader2 className="h-3 w-3 text-muted-foreground animate-spin" />
                ) : state?.items ? (
                  <span className="text-xs px-1.5 py-0.5 rounded-full bg-accent text-muted-foreground tabular-nums">
                    {Math.max(state.items.length, state.total ?? 0)} 条
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    点击展开
                  </span>
                )}
                <ChevronDown
                  className={cn(
                    "h-4 w-4 text-muted-foreground transition-transform ml-auto",
                    isCollapsed ? "-rotate-90" : "rotate-0"
                  )}
                />
              </button>

              {!isCollapsed && state && !state.loading && (state.total ?? 0) > state.items.length && (
                <p className="mb-3 text-xs text-muted-foreground">
                  列表只加载最新 {state.items.length} 条，当日共 {state.total} 条。
                </p>
              )}

              <div
                inert={(!isCollapsed && state && !state.loading && groups.length > 0) ? undefined : true}
                className={cn(
                  "grid transition-all duration-300 ease-in-out",
                  !isCollapsed && state && !state.loading && groups.length > 0
                    ? "grid-rows-[1fr] opacity-100"
                    : "grid-rows-[0fr] opacity-0"
                )}
              >
                <div className="overflow-hidden min-h-0 p-px">
                  {state && !state.loading && groups.length > 0 && (
                    <ul className="space-y-4 list-none">
                      {groups.flatMap(g => g.items).map((item, i) => (
                        <li key={item.id ?? `${date}-${i}`}>
                          <NewsCard item={item} index={i} />
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
