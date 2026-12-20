import FocusStocks, { countFocusStocks, type FocusStocksData } from "@/components/FocusStocks";
import { cn } from "@/lib/utils";

export default function FollowUpSection({
  watchPoints = [],
  focusStocks,
  layout = "stacked",
  className,
}: {
  watchPoints?: string[];
  focusStocks?: FocusStocksData;
  /** split 用于详情页：观察点在左，重点个股在右；窄屏自动回落为单列。 */
  layout?: "stacked" | "split";
  className?: string;
}) {
  const hasWatchPoints = watchPoints.length > 0;
  const hasFocusStocks = countFocusStocks(focusStocks) > 0;
  if (!hasWatchPoints && !hasFocusStocks) return null;

  const split = layout === "split" && hasWatchPoints && hasFocusStocks;
  return (
    <div
      className={cn(
        split
          ? "grid gap-4 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.25fr)] md:gap-5"
          : "space-y-3",
        className,
      )}
    >
      {hasWatchPoints && (
        <section className={cn("min-w-0", split && "md:border-r md:border-border/60 md:pr-5")}>
          <div className="flex min-h-5 items-center gap-2">
            <h4 className="text-caption font-semibold text-foreground">观察点</h4>
            <span className="text-micro tabular-nums text-muted-foreground">
              {watchPoints.length}
            </span>
          </div>
          <ul className="mt-2 space-y-1.5">
            {watchPoints.map((point, index) => (
              <li
                key={`${index}-${point}`}
                className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"
              >
                <span
                  className="mt-[0.55em] size-1.5 shrink-0 rounded-full bg-primary/70"
                  aria-hidden="true"
                />
                <span className="min-w-0">{point}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {hasFocusStocks && <FocusStocks stocks={focusStocks} />}
    </div>
  );
}
