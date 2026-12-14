import { Card, CardContent } from "./ui/card";
import { cn } from "@/lib/utils";
import { parseItemTime, formatTime } from "@/lib/format";
import { CATEGORY_LABELS } from "@/lib/constants";
import SignalBadge from "./SignalBadge";

interface NewsCardProps {
  item: {
    id?: number | string;
    rich_text?: string;
    content?: string;
    docurl?: string;
    published_at?: string;
    create_time?: string;
    analysis?: {
      id: number;
      signal_score: number;
      category: string;
    } | null;
  };
  index: number;
}

export default function NewsCard({ item, index }: NewsCardProps) {
  const isAnimated = index < 10;
  const time = parseItemTime(item);
  const text = item.rich_text || item.content || "";
  const analysis = item.analysis;
  const hasSignal = analysis && analysis.signal_score >= 3;

  return (
    <Card
      className={cn(
        "py-0", // 垂直内边距交给 CardContent，避免与 py-(--card-spacing) 叠加
        isAnimated && "news-card",
        analysis && !hasSignal && "opacity-80"
      )}
      style={isAnimated ? { animationDelay: `${index * 50}ms` } : undefined}
    >
      <CardContent className="p-4 sm:p-5 flex gap-3 sm:gap-4">
        <span className="text-xs lg:text-sm text-muted-foreground tabular-nums shrink-0 mt-[5px] font-medium">
          {formatTime(time)}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm lg:text-base leading-loose text-foreground">
            {text}
          </p>
          {(item.docurl || analysis) && (
            <div className="flex items-center gap-2 pt-1.5">
              {item.docurl && (
                <a
                  href={item.docurl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-primary no-underline"
                >
                  阅读原文
                </a>
              )}
              {analysis && (
                <span className="text-xs text-muted-foreground">
                  {CATEGORY_LABELS[analysis.category as keyof typeof CATEGORY_LABELS] || analysis.category || ""}
                </span>
              )}
            </div>
          )}
        </div>

        {/* 信号分析页已下线：徽章只做强弱提示，自身 tooltip 可读分数 */}
        <div className="shrink-0 flex items-start mt-[3px]">
          <SignalBadge
            score={analysis?.signal_score ?? 0}
            size="sm"
            showLowScores={!hasSignal}
          />
        </div>
      </CardContent>
    </Card>
  );
}
