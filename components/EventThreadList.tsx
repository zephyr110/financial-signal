import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, ListChecks, AlertCircle, Zap, ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";
import { track } from "@/lib/track";
import EmptyData from "@/components/EmptyData";
import FollowUpSection from "@/components/FollowUpSection";
import { countFocusStocks } from "@/components/FocusStocks";
import { industryDisplayName } from "@/lib/constants";

const stageLabels = {
  early: "早期",
  brewing: "发酵中",
  spreading: "全面扩散",
  priced_in: "成熟定价",
};

const stageColors = {
  early: "bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300",
  brewing: "bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300",
  spreading: "bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300",
  priced_in: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400",
};

const confidenceIcons = {
  high: { icon: Zap, color: "text-amber-500" },
  medium: { icon: AlertCircle, color: "text-muted-foreground" },
};

export interface EventThreadRunStatus {
  status: string;
  error: string | null;
  finishedAt?: string | null;
}

export default function EventThreadList({
  threads,
  focusThreadId,
  status,
  filterActive = false,
}: {
  threads?: any[];
  focusThreadId?: string | null;
  status?: EventThreadRunStatus | null;
  /** 是否启用了关注行业筛选：用于区分「筛选为空」与「还没有线索」 */
  filterActive?: boolean;
}) {
  const failed = status?.status === "failed";
  const hasThreads = !!threads && threads.length > 0;
  // 配置/鉴权类错误重试不会自愈：提示去检查设置，不承诺自动重试。
  const configError = /not configured|API[ _-]?Key|未配置|unauthori[sz]ed|401|403/i.test(status?.error || "");
  const errorSuffix = status?.error ? `：${status.error}` : "";
  return (
    <div className="bg-card border rounded-card p-panel mb-section">
      {failed && (
        <div
          role="alert"
          className={cn(
            "flex items-start gap-2 rounded-control border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-body-sm text-muted-foreground",
            (hasThreads || filterActive) && "mb-3",
          )}
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden="true" />
          <span className="leading-relaxed">
            事件线索生成失败{errorSuffix}，{configError ? "请检查 设置 → 模型 配置" : "系统会自动重试"}
          </span>
        </div>
      )}
      {hasThreads ? (
        <div className="max-h-80 overflow-y-auto overscroll-contain p-1.5 pr-3 [scrollbar-gutter:stable]">
          {/* 内边距给卡片 ring 留出绘制空间，也避免滚动条压住卡片右边 */}
          <div className="space-y-3">
            {threads.map((thread) => (
              <EventThreadCard
                key={thread.id}
                thread={thread}
                focus={focusThreadId != null && String(thread.id) === String(focusThreadId)}
              />
            ))}
          </div>
        </div>
      ) : filterActive ? (
        <EmptyData message="当前关注行业下暂无事件线索，可清除关注筛选查看全部" className="min-h-40" />
      ) : failed ? null : (
        <EmptyData message="暂无事件线索，数据分析完成后自动生成" className="min-h-40" />
      )}
    </div>
  );
}

function EventThreadCard({ thread, focus = false }: { thread: any; focus?: boolean }) {
  const [open, setOpen] = useState(false);
  const [located, setLocated] = useState(focus);
  const cardRef = useRef<HTMLDivElement>(null);
  const ConfidenceIcon = confidenceIcons[thread.confidence]?.icon || AlertCircle;
  const hasWatchPoints = (thread.watch_points?.length || 0) > 0;
  const hasFollowUp = hasWatchPoints || countFocusStocks(thread.focus_stocks) > 0;

  // 从线索详情返回时展开并滚到目标卡；高亮只留一会儿，避免长期干扰阅读。
  useEffect(() => {
    if (!focus) return;
    setOpen(true);
    setLocated(true);
    const scrollTimer = window.setTimeout(() => {
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      cardRef.current?.scrollIntoView({
        behavior: reduceMotion ? "auto" : "smooth",
        block: "center",
      });
    }, 80);
    const highlightTimer = window.setTimeout(() => setLocated(false), 2600);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(highlightTimer);
    };
  }, [focus]);

  return (
    <div
      ref={cardRef}
      data-located={located ? "true" : undefined}
      className={cn(
        "border rounded-card overflow-hidden transition-shadow duration-500",
        located && "border-primary/60 ring-2 ring-primary/30",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-3 p-3 text-left hover:bg-accent/50 transition-colors"
      >
        <ConfidenceIcon
          className={cn("h-4 w-4 shrink-0", confidenceIcons[thread.confidence]?.color)}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-foreground">
              {thread.title}
            </span>
            <span className={cn(
              "text-xs px-1.5 py-0.5 rounded-full font-medium",
              stageColors[thread.stage] || stageColors.early
            )}>
              {stageLabels[thread.stage] || thread.stage}
            </span>
          </div>
          {!open && (
            <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">
              {thread.narrative}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground shrink-0">
          <span>{thread.news_ids?.length || 0} 条</span>
          <ChevronDown
            className={cn("h-4 w-4 transition-transform", open && "rotate-180")}
          />
        </div>
      </button>

      <div
        inert={open ? undefined : true}
        className={cn(
          "grid transition-all duration-300 ease-in-out",
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        )}
      >
        <div className="overflow-hidden min-h-0">
        <div className="px-3 pb-3 border-t pt-2 space-y-2">
          <p className="text-sm text-foreground leading-relaxed">
            {thread.narrative}
          </p>
          {thread.industries?.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs text-muted-foreground">涉及行业：</span>
              {Array.from(new Set<string>(thread.industries.map(industryDisplayName))).map((ind: string) => (
                <span
                  key={ind}
                  className="text-xs px-1.5 py-0.5 rounded-chip bg-accent text-accent-foreground"
                >
                  {ind}
                </span>
              ))}
            </div>
          )}
          {hasFollowUp && (
            <div className="rounded-item bg-muted/30 px-2.5 py-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <ListChecks className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                后续关注
              </div>
              <FollowUpSection
                watchPoints={thread.watch_points || []}
                focusStocks={thread.focus_stocks}
                className="mt-2"
              />
            </div>
          )}
          {thread.id != null && (
            <div className="pt-1.5">
              <Link
                href={`/thread/${thread.id}`}
                className="text-xs text-primary hover:underline inline-flex items-center gap-1"
                onClick={() => track('thread_expand', { id: thread.id })}
              >
                查看完整线索 <ExternalLink className="h-3 w-3" />
              </Link>
            </div>
          )}
        </div>
        </div>
      </div>
    </div>
  );
}
