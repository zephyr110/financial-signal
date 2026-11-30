import Link from "next/link";
import { Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button, buttonVariants } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";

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

function AddToPortfolio({ stock }: { stock: FocusStock }) {
  if (!stock.code) {
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        className="shrink-0 text-muted-foreground opacity-50"
        disabled
        title="缺少股票代码，无法录入持仓"
        aria-label={`${stock.name}缺少股票代码，无法录入持仓`}
      >
        <Plus aria-hidden="true" />
      </Button>
    );
  }
  return (
    <Hint content="录入持仓">
      <Link
        href={`/portfolio?add=${encodeURIComponent(stock.code)}`}
        className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "shrink-0")}
        aria-label={`将${stock.name}录入持仓`}
      >
        <Plus aria-hidden="true" />
      </Link>
    </Hint>
  );
}

function FocusStockItem({ tone, stock }: { tone: Tone; stock: FocusStock }) {
  const reasons = stock.reasons || [];
  return (
    <li className="text-xs leading-relaxed">
      <div className="flex items-start gap-1.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-1.5">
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
              <span className="text-[10px] font-normal tabular-nums text-muted-foreground">
                {stock.code}
              </span>
            )}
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
        </div>
        <AddToPortfolio stock={stock} />
      </div>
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
    .filter((group) => group.stocks.length > 0);
  if (groups.length === 0) return null;

  return (
    <section className={cn("min-w-0", className)}>
      <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1">
        <h4 className="text-xs font-semibold text-foreground">重点个股</h4>
        {groups.map((group) => (
          <span
            key={group.tone}
            className={cn(
              "rounded-full border px-1.5 py-0 text-[10px] font-medium",
              TONE[group.tone].badgeClass,
            )}
          >
            {TONE[group.tone].label} {group.stocks.length}
          </span>
        ))}
      </div>
      <div className="mt-2 space-y-2">
        {groups.map(({ tone, stocks: groupStocks }) => (
          <section
            key={tone}
            className={cn("rounded-md border px-2.5 py-2", TONE[tone].groupClass)}
          >
            <div className="flex items-center justify-between gap-2">
              <h5
                className={cn(
                  "inline-flex h-5 items-center gap-1 rounded-full border px-2 text-[11px] font-semibold",
                  TONE[tone].badgeClass,
                )}
              >
                <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
                {TONE[tone].label}
              </h5>
              <span className="text-[10px] tabular-nums text-muted-foreground">
                {groupStocks.length} 只
              </span>
            </div>
            <ol className="mt-1.5 list-decimal space-y-2 pl-5 marker:text-muted-foreground">
              {groupStocks.map((stock) => (
                <FocusStockItem key={stock.code || stock.name} tone={tone} stock={stock} />
              ))}
            </ol>
          </section>
        ))}
      </div>
    </section>
  );
}
