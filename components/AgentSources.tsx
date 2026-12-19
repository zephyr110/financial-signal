import { BookOpen, XCircle } from "lucide-react";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import type { ToolCallInfo } from "@/types/agent-chat";
import { getToolLabel } from "@/lib/agent/tool-labels";
import { sanitizeToolSummary } from "@/lib/safe-json";
import { cn } from "@/lib/utils";

/** 回答末尾的「来源与工具记录」（AI Elements Sources 模式）：逐条列出已完成/失败的工具与摘要 */
export function AgentSources({ tools }: { tools: ToolCallInfo[] }) {
  const sources = tools.filter(
    (tool) => tool.status === "done" || tool.status === "error"
  );
  if (sources.length === 0) return null;

  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger>
          <TraceLine>
            <TraceIcon>
              <BookOpen />
            </TraceIcon>
            <TraceTitle>来源与工具记录（{sources.length}）</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <Trace className="gap-1.5">
            {sources.map((tool, index) => (
              <TraceLine
                key={`${tool.name}-${index}`}
                status={tool.status === "error" ? "error" : undefined}
                className="items-start text-xs"
              >
                <TraceIcon className="mt-0.5">
                  {tool.status === "error" ? <XCircle /> : <BookOpen />}
                </TraceIcon>
                <span className="min-w-0 flex-1">
                  <span
                    className={cn(
                      "block font-medium",
                      tool.status === "error" ? undefined : "text-foreground/80"
                    )}
                  >
                    {getToolLabel(tool.name)}
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-muted-foreground">
                    {tool.summary ? sanitizeToolSummary(tool.summary) : "已执行"}
                  </span>
                </span>
              </TraceLine>
            ))}
          </Trace>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
