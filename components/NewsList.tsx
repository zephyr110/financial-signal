import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import NewsCard from "./NewsCard";
import { cn } from "@/lib/utils";
import { dateKeyFromItem, formatDayLabel } from "@/lib/format";
import { http, HttpError } from "@/lib/http/client";
import { CATEGORY_LABELS } from "@/lib/constants";

function groupByDate(items: any[]) {
  const map = new Map<string, any[]>();
  for (const item of items) {
    const key = dateKeyFromItem(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(item);
  }
  return Array.from(map.entries()).map(([date, dayItems]) => ({ date, items: dayItems }));
}

const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS);

function categoryLabel(key: string) {
  return (CATEGORY_LABELS as Record<string, string>)[key] || key;
}

function FilterChip({
  active, onClick, children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-8 items-center gap-1 rounded-full border px-2.5 text-caption font-medium transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "border-primary/30 bg-primary/10 text-primary"
          : "border-border bg-card text-muted-foreground hover:border-primary/30 hover:bg-accent hover:text-foreground"
      )}
    >
      {children}
    </button>
  );
}

interface Props {
  todayItems: any[];
  pastDates: string[];
}

export default function NewsList({ todayItems, pastDates }: Props) {
  // Past date states: { [date]: { loading: bool, items: any[], total?: number } }
  const [todayCollapsed, setTodayCollapsed] = useState(false);
  const [category, setCategory] = useState<string | null>(null);

  const [pastState, setPastState] = useState<Record<string, { loading: boolean; items: any[]; total?: number }>>({});

  // All past dates collapsed by default
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const d of pastDates) init[d] = true;
    return init;
  });

  // 只列今日实际出现过的分类；顺序沿用常量表，未知分类排最后。
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of todayItems || []) {
      const c = item?.analysis?.category;
      if (typeof c === "string" && c) counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    return counts;
  }, [todayItems]);

  const filterCategories = useMemo(
    () =>
      Array.from(categoryCounts.keys()).sort((a, b) => {
        const ia = CATEGORY_ORDER.indexOf(a);
        const ib = CATEGORY_ORDER.indexOf(b);
        return (ia < 0 ? CATEGORY_ORDER.length : ia) - (ib < 0 ? CATEGORY_ORDER.length : ib);
      }),
    [categoryCounts]
  );

  // 实时刷新后所选分类可能消失，此时回落到「全部」。
  const activeCategory = category && categoryCounts.has(category) ? category : null;

  const todayGroups = useMemo(() => {
    return groupByDate(todayItems || [])
      .map((group) => ({
        ...group,
        items: activeCategory
          ? group.items.filter((item) => item?.analysis?.category === activeCategory)
          : group.items,
      }))
      .filter((group) => group.items.length > 0);
  }, [todayItems, activeCategory]);

  const toggleDate = async (date: string) => {
    const isCollapsed = collapsed[date];

    if (isCollapsed && !pastState[date]) {
      // First expand — fetch data for this date
      setCollapsed(prev => ({ ...prev, [date]: false }));
      setPastState(prev => ({ ...prev, [date]: { loading: true, items: [] } }));
      try {
        // 带 includeSignals：历史日期也显示信号徽章与分类
        const data = await http.get<{ items?: any[]; total?: number }>(`/api/news?date=${date}&includeSignals=1`);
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
    <div>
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

      {filterCategories.length > 0 && (
        <div
          className="mb-4 flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="按分类筛选今日快讯"
        >
          <span className="shrink-0 text-caption text-muted-foreground">按分类：</span>
          <FilterChip active={!activeCategory} onClick={() => setCategory(null)}>
            全部
            <span className="tabular-nums opacity-70">{todayItems.length}</span>
          </FilterChip>
          {filterCategories.map((key) => {
            const active = activeCategory === key;
            return (
              <FilterChip
                key={key}
                active={active}
                onClick={() => setCategory(active ? null : key)}
              >
                {categoryLabel(key)}
                <span className="tabular-nums opacity-70">{categoryCounts.get(key)}</span>
              </FilterChip>
            );
          })}
        </div>
      )}

      <div className="relative">
        <div className="absolute left-[7px] top-2 bottom-2 w-px bg-border" aria-hidden />

        <div className="space-y-6">
          {/* Today — toggleable, default expanded */}
          {todayGroups.map((group) => (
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
                <span className="text-title-sm font-semibold text-foreground">
                  {formatDayLabel(group.date)}
                </span>
                <span className="text-caption px-1.5 py-0.5 rounded-full bg-accent text-muted-foreground tabular-nums">
                  {group.items.length} 条
                </span>
                <ChevronDown
                  className={cn(
                    "h-4 w-4 text-muted-foreground transition-transform ml-auto",
                    todayCollapsed ? "-rotate-90" : "rotate-0"
                  )}
                />
              </button>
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
          ))}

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
                  <span className="text-title-sm font-semibold text-foreground">
                    {formatDayLabel(date)}
                  </span>
                  {state?.loading ? (
                    <Loader2 className="h-3 w-3 text-muted-foreground animate-spin" />
                  ) : state?.items ? (
                    <span className="text-caption px-1.5 py-0.5 rounded-full bg-accent text-muted-foreground tabular-nums">
                      {Math.max(state.items.length, state.total ?? 0)} 条
                    </span>
                  ) : (
                    <span className="text-caption text-muted-foreground">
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
    </div>
  );
}
