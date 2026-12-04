import { useEffect, useState } from "react";
import {
  Sparkles,
  Wrench,
  Loader2,
  CheckCircle2,
  XCircle,
  ChevronDown,
  Archive,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Separator } from "@/components/ui/separator";
import type { ProcessingBlock, ToolCallInfo } from "@/types/agent-chat";
import { getToolLabel } from "@/lib/agent/tool-labels";
import { stripToolProtocolFromAnswer } from "@/lib/agent/format";
import { displayToolArgs, sanitizeToolSummary } from "@/lib/safe-json";

interface AgentProcessingBlockProps {
  processing: ProcessingBlock;
}

function StatusBadge({ tool }: { tool: ToolCallInfo }) {
  if (tool.status === "done") {
    return (
      <Badge
        variant="outline"
        className="h-5 gap-1 border-positive/25 bg-positive/5 text-positive"
      >
        <CheckCircle2 data-icon="inline-start" />
        完成
      </Badge>
    );
  }
  if (tool.status === "error") {
    return (
      <Badge variant="destructive" className="h-5 gap-1">
        <XCircle data-icon="inline-start" />
        失败
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" className="h-5 gap-1 text-muted-foreground">
      <Loader2 data-icon="inline-start" className="animate-spin" />
      执行中
    </Badge>
  );
}

/**
 * 单轮思考 + 工具调用。参考 DeepSeek chat-demo：标题行定高、活动时文字流光而非跳动圆点，
 * 展开态默认跟随轮次（进行中展开、完成后收起），用户手动操作后不再自动切换。
 */
export function AgentProcessingBlock({ processing }: AgentProcessingBlockProps) {
  const { tools, active, compaction } = processing;
  const [open, setOpen] = useState(active);
  const [userToggled, setUserToggled] = useState(false);
  const [compactOpen, setCompactOpen] = useState(false);

  // 未手动干预时跟随轮次状态：进行中展开看步骤，完成后收起为一行摘要
  useEffect(() => {
    if (!userToggled) setOpen(active);
  }, [active, userToggled]);

  const handleOpenChange = (next: boolean) => {
    setUserToggled(true);
    setOpen(next);
  };

  const doneCount = tools.filter((t) => t.status === "done").length;
  const errorCount = tools.filter((t) => t.status === "error").length;
  const runningCount = tools.filter(
    (t) => t.status !== "done" && t.status !== "error"
  ).length;

  const summaryLabel = active
    ? compaction?.status === "running"
      ? "正在压缩历史上下文"
      : runningCount > 0
        ? "正在调用工具"
        : "思考中"
    : compaction && tools.length === 0
      ? compaction.status === "failed"
        ? "压缩失败"
        : "已压缩历史上下文"
      : tools.length > 0
        ? `已调用 ${tools.length} 个工具`
        : "思考过程";

  return (
    <div className="w-full min-w-0">
      <Collapsible open={open} onOpenChange={handleOpenChange}>
        <div
          className={cn(
            "overflow-hidden rounded-xl bg-card text-card-foreground ring-1 ring-foreground/10 transition-[box-shadow,ring-color] duration-300",
            active && "ring-primary/20 shadow-sm",
            open && !active && "shadow-xs"
          )}
        >
          <CollapsibleTrigger
            className={cn(
              "flex h-9 w-full cursor-pointer items-center gap-2 px-3.5 text-left text-sm outline-none",
              "transition-colors hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
              open && "bg-muted/30"
            )}
          >
            <Sparkles className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span
              className={cn(
                "min-w-0 flex-1 truncate font-medium",
                active ? "agent-think-shimmer" : "text-foreground"
              )}
            >
              {summaryLabel}
            </span>

            {!active && (tools.length > 0 || compaction?.status === "done") && (
              <Badge
                variant="outline"
                className={cn(
                  "hidden h-5 shrink-0 sm:inline-flex",
                  errorCount > 0
                    ? "border-destructive/30 bg-destructive/5 text-destructive"
                    : "border-positive/25 bg-positive/5 text-positive"
                )}
              >
                {errorCount > 0 ? `${errorCount} 失败` : compaction && tools.length === 0 ? "已压缩" : `${doneCount} 完成`}
              </Badge>
            )}

            <ChevronDown
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-300",
                open && "rotate-180"
              )}
            />
          </CollapsibleTrigger>

          <CollapsibleContent>
            <div
              className={cn(
                "grid transition-[grid-template-rows,opacity] duration-300 ease-in-out",
                open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
              )}
            >
              <div className="overflow-hidden">
                <Separator className="" />
                <div className="space-y-1.5 px-3 py-2">
                  {compaction && (
                    <CompactionRow compaction={compaction} open={compactOpen} onOpenChange={setCompactOpen} />
                  )}

                  {/* 首个工具出现前只占一行固定高度，避免事件间反复插拔造成纵向跳动 */}
                  {active && !compaction && tools.length === 0 && (
                    <div className="flex h-8 items-center gap-2 rounded-md bg-muted/40 px-2.5 text-xs text-muted-foreground">
                      <span className="size-1.5 shrink-0 rounded-full bg-primary/60" aria-hidden />
                      正在分析并规划下一步
                    </div>
                  )}

                  {tools.map((tool, i) => (
                    <ToolStepRow key={`${tool.name}-${i}`} tool={tool} />
                  ))}
                </div>
              </div>
            </div>
          </CollapsibleContent>
        </div>
      </Collapsible>
    </div>
  );
}

function CompactionRow({
  compaction,
  open,
  onOpenChange,
}: {
  compaction: NonNullable<ProcessingBlock["compaction"]>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const isRunning = compaction.status === "running";
  const isFailed = compaction.status === "failed";
  const label = isRunning
    ? `正在压缩 ${compaction.summarizedCount ?? "…"} 条历史消息`
    : isFailed
      ? `历史压缩失败，已使用完整上下文继续`
      : `已压缩 ${compaction.summarizedCount ?? ""} 条历史消息`;

  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <div className="overflow-hidden rounded-md ring-1 ring-foreground/8">
        <CollapsibleTrigger
          className={cn(
            "flex h-8 w-full items-center gap-2 px-2.5 text-left text-xs outline-none",
            "transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
            open && "bg-muted/25"
          )}
        >
          <Archive className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{label}</span>
          {isRunning ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : isFailed ? (
            <XCircle className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <ChevronDown
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200",
                open && "rotate-180"
              )}
            />
          )}
        </CollapsibleTrigger>
        {!isRunning && !isFailed && compaction.summary && (
          <CollapsibleContent>
            <Separator className="" />
            <p className="bg-muted/20 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
              {sanitizeToolSummary(stripToolProtocolFromAnswer(compaction.summary))}
            </p>
          </CollapsibleContent>
        )}
      </div>
    </Collapsible>
  );
}

function ToolStepRow({ tool }: { tool: ToolCallInfo }) {
  // 参数默认收起：执行中自动展开会让步骤区随每个事件长高
  const [argsOpen, setArgsOpen] = useState(false);

  return (
    <Collapsible open={argsOpen} onOpenChange={setArgsOpen}>
      <div className="overflow-hidden rounded-md ring-1 ring-foreground/8">
        <CollapsibleTrigger
          className={cn(
            "flex h-8 w-full items-center gap-2 px-2.5 text-left text-xs outline-none",
            "transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
            argsOpen && "bg-muted/25"
          )}
        >
          <Wrench className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {getToolLabel(tool.name)}
          </span>
          <StatusBadge tool={tool} />
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200",
              argsOpen && "rotate-180"
            )}
          />
        </CollapsibleTrigger>

        <CollapsibleContent>
          <div
            className={cn(
              "grid transition-[grid-template-rows,opacity] duration-200 ease-in-out",
              argsOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
            )}
          >
            <div className="overflow-hidden">
              <Separator className="" />
              <div className="space-y-2 bg-muted/20 p-3">
                <div>
                  <p className="mb-1 font-mono text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
                    参数
                  </p>
                  <pre className="overflow-x-auto rounded-md bg-background/80 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground ring-1 ring-foreground/6 whitespace-pre-wrap">
                    {displayToolArgs(tool.args)}
                  </pre>
                </div>
                {tool.summary && (
                  <div>
                    <p className="mb-1 font-mono text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
                      结果摘要
                    </p>
                    <p className="rounded-md bg-background/80 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground ring-1 ring-foreground/6 whitespace-pre-wrap break-all">
                      {sanitizeToolSummary(tool.summary)}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}
