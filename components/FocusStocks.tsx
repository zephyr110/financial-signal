import { useState } from "react";
import Link from "next/link";
import { Check, Loader2, Plus, RotateCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import { http } from "@/lib/http/client";

export interface FocusStockReason {
  text: string;
  stance: "positive" | "negative" | "neutral" | "mixed" | string;
}

export interface FocusStock {
  name: string;
  code: string | null;
  reasons?: FocusStockReason[];
}

export interface FocusStocksData {
  bullish?: FocusStock[];
  bearish?: FocusStock[];
  watch?: FocusStock[];
}

// A股惯例：红涨绿跌；方向同时有文字标签，不靠颜色单独传达
const TONE = {
  bullish: {
    label: "看涨",
    badgeClass: "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300",
    groupClass: "border-red-500/20 bg-red-500/[0.04]",
  },
  bearish: {
    label: "看跌",
    badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    groupClass: "border-emerald-500/20 bg-emerald-500/[0.04]",
  },
  watch: {
    label: "待观察",
    badgeClass: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    groupClass: "border-amber-500/20 bg-amber-500/[0.04]",
  },
} as const;

type Tone = keyof typeof TONE;

const REASON_TONE: Record<string, { label: string; className: string }> = {
  positive: { label: "偏多", className: "text-red-600 dark:text-red-400" },
  negative: { label: "偏空", className: "text-emerald-600 dark:text-emerald-400" },
  neutral: { label: "中性", className: "text-muted-foreground" },
  mixed: { label: "多空交织", className: "text-amber-600 dark:text-amber-400" },
};

export function countFocusStocks(stocks?: FocusStocksData): number {
  return (stocks?.bullish?.length || 0) + (stocks?.bearish?.length || 0) + (stocks?.watch?.length || 0);
}

function AddToWatchlist({ stock }: { stock: FocusStock }) {
  const [state, setState] = useState<"idle" | "busy" | "added" | "error">("idle");

  if (!stock.code) {
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        className="shrink-0 text-muted-foreground opacity-50"
        disabled
        title="缺少股票代码，无法加入自选"
        aria-label={`${stock.name}缺少股票代码，无法加入自选`}
      >
        <Plus aria-hidden="true" />
      </Button>
    );
  }

  async function add() {
    if (state === "busy" || state === "added") return;
    setState("busy");
    try {
      await http.post(
        "/api/cockpit/watchlist",
        { code: stock.code },
        { fallbackMessage: "加入自选失败。" },
      );
      setState("added");
    } catch {
      setState("error");
    }
  }

  const hint = state === "added"
    ? "已在自选中"
    : state === "error"
      ? "加入失败，点击重试"
      : state === "busy"
        ? "正在加入…"
        : "添加为自选";
  const label = state === "added"
    ? `${stock.name}已在自选中`
    : state === "error"
      ? `${stock.name}加入自选失败，点击重试`
      : state === "busy"
        ? `正在将${stock.name}加入自选`
        : `将${stock.name}添加为自选`;

  return (
    <Hint content={hint}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={cn(
          "shrink-0",
          state === "added" && "text-emerald-600 dark:text-emerald-400",
          state === "error" && "text-destructive",
        )}
        disabled={state === "busy" || state === "added"}
        aria-label={label}
        onClick={() => void add()}
      >
        {state === "added" ? (
          <Check aria-hidden="true" />
        ) : state === "error" ? (
          <RotateCw aria-hidden="true" />
        ) : state === "busy" ? (
          <Loader2 className="animate-spin" aria-hidden="true" />
        ) : (
          <Plus aria-hidden="true" />
        )}
      </Button>
    </Hint>
  );
}

type FocusStockGroup = {
  key: string;
  stocks: FocusStock[];
  reasons: FocusStockReason[];
};

/** 同一方向内依据完全相同（顺序无关）的个股并成一行，避免同一句依据重复多遍。 */
function groupStocksByReason(stocks: FocusStock[]): FocusStockGroup[] {
  const groups = new Map<string, FocusStockGroup>();
  for (const stock of stocks) {
    const reasons = stock.reasons || [];
    const key = reasons.length === 0
      ? "no-reason"
      : JSON.stringify(reasons.map((reason) => [reason.stance, reason.text.trim()]).sort());
    const existing = groups.get(key);
    if (existing) existing.stocks.push(stock);
    else groups.set(key, { key, stocks: [stock], reasons });
  }
  return [...groups.values()];
}

function FocusStockRow({ tone, stocks }: { tone: Tone; stocks: FocusStock[] }) {
  const reasons = stocks[0]?.reasons || [];
  return (
    <li className="text-xs leading-relaxed">
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
        {stocks.map((stock, index) => (
          <span
            key={`${stock.code || stock.name}-${index}`}
            className="inline-flex items-center gap-1"
          >
            {stock.code ? (
              <Link
                href={`/stock/${encodeURIComponent(stock.code)}`}
                className="font-medium text-foreground hover:text-primary hover:underline"
              >
                {stock.name}
              </Link>
            ) : (
              <span className="font-medium text-foreground">{stock.name}</span>
            )}
            {stock.code && (
              <span className="text-micro font-normal tabular-nums text-muted-foreground">
                {stock.code}
              </span>
            )}
            <AddToWatchlist stock={stock} />
            {/* 分隔符归前一个名字，换行时不会以「、」开头 */}
            {index < stocks.length - 1 && (
              <span className="text-muted-foreground" aria-hidden="true">、</span>
            )}
          </span>
        ))}
      </div>
      <p className="mt-0.5 text-muted-foreground">
        <span className="font-medium text-foreground/70">依据：</span>
        {reasons.length > 0 ? (
          reasons.map((reason, index) => (
            <span key={`${reason.stance}-${index}`}>
              {index > 0 && "；"}
              {tone === "watch" && REASON_TONE[reason.stance] && (
                <span className={cn("mr-0.5", REASON_TONE[reason.stance].className)}>
                  {REASON_TONE[reason.stance].label}
                </span>
              )}
              {reason.text}
            </span>
          ))
        ) : (
          <span>暂无分析摘要，依据成员新闻情绪加权判定。</span>
        )}
      </p>
    </li>
  );
}

export default function FocusStocks({
  stocks,
  className,
}: {
  stocks?: FocusStocksData;
  className?: string;
}) {
  const groups = (["bullish", "bearish", "watch"] as const)
    .map((tone) => ({ tone, stocks: stocks?.[tone] || [] }))
    .filter((group) => group.stocks.length > 0)
    .map((group) => ({ ...group, rows: groupStocksByReason(group.stocks) }));
  if (groups.length === 0) return null;

  return (
    <section className={cn("min-w-0", className)}>
      <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1">
        <h4 className="text-caption font-semibold text-foreground">重点个股</h4>
        {groups.map((group) => (
          <span
            key={group.tone}
            className={cn(
              "rounded-full border px-1.5 py-0 text-micro font-medium",
              TONE[group.tone].badgeClass,
            )}
          >
            {TONE[group.tone].label} {group.stocks.length}
          </span>
        ))}
      </div>
      <div className="mt-2 space-y-2">
        {groups.map(({ tone, stocks: groupStocks, rows }) => (
          <section
            key={tone}
            className={cn("rounded-item border px-2.5 py-2", TONE[tone].groupClass)}
          >
            <div className="flex items-center justify-between gap-2">
              <h5
                className={cn(
                  "inline-flex h-5 items-center gap-1 rounded-full border px-2 text-micro font-semibold",
                  TONE[tone].badgeClass,
                )}
              >
                <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
                {TONE[tone].label}
              </h5>
              <span className="text-micro tabular-nums text-muted-foreground">
                {groupStocks.length} 只
              </span>
            </div>
            <ol className="mt-1.5 list-decimal space-y-2 pl-5 marker:text-muted-foreground">
              {rows.map((row) => (
                <FocusStockRow key={row.key} tone={tone} stocks={row.stocks} />
              ))}
            </ol>
          </section>
        ))}
      </div>
    </section>
  );
}
