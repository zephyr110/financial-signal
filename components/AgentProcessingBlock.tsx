import type { ReactNode } from "react";
import {
  Archive,
  CheckCircle2,
  CircleAlert,
  Loader2,
  Sparkles,
  Wrench,
  XCircle,
} from "lucide-react";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block";
import type { ProcessingBlock, ToolCallInfo } from "@/types/agent-chat";
import { getToolLabel } from "@/lib/agent/tool-labels";
import { stripToolProtocolFromAnswer } from "@/lib/agent/format";
import { displayToolArgs, sanitizeToolSummary } from "@/lib/safe-json";
import { cn } from "@/lib/utils";

interface AgentProcessingBlockProps {
  processing: ProcessingBlock;
}

/**
 * 单轮思考 + 工具调用（AI Elements Task/Trace 模式）。默认折叠，避免步骤区挤占对话；
 * 进行中标题扫光 + 旋转图标，折叠状态下也能看出正在工作。全程不受控，用户手动展开后不会自动收起。
 */
export function AgentProcessingBlock({ processing }: AgentProcessingBlockProps) {
  const { tools, active, thinking, compaction } = processing;

  const doneCount = tools.filter((t) => t.status === "done").length;
  const errorCount = tools.filter((t) => t.status === "error").length;
  const runningCount = tools.filter(
    (t) => t.status !== "done" && t.status !== "error"
  ).length;

  // 回答开始流式输出后思考已结束，此时不再显示“思考中”和扫光
  const processActive =
    active && (thinking || runningCount > 0 || compaction?.status === "running");
  // 部分工具失败但仍有成功结果时视为已完成，只在详情里标失败数；全失败才整行标错
  const summaryIsError =
    (errorCount > 0 && doneCount === 0) ||
    (compaction?.status === "failed" && tools.length === 0);

  const summaryLabel = processActive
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

  const summaryDetail = !processActive
    ? errorCount > 0
      ? doneCount > 0
        ? `${doneCount} 完成 · ${errorCount} 失败`
        : `${errorCount} 失败`
      : doneCount > 0
        ? `${doneCount} 完成`
        : undefined
    : undefined;

  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger>
          {/* min-h-7 与 28px 头像同高，头像与摘要行中心对齐 */}
          <TraceLine
            status={processActive ? "running" : summaryIsError ? "error" : undefined}
            className="min-h-7"
          >
            <TraceIcon>
              {processActive ? (
                <Loader2 className="animate-spin" />
              ) : summaryIsError ? (
                <CircleAlert />
              ) : (
                <CheckCircle2 />
              )}
            </TraceIcon>
            <TraceTitle className="font-medium">{summaryLabel}</TraceTitle>
            {summaryDetail && (
              <TraceDescription className={cn(errorCount > 0 && "text-destructive/80")}>
                {summaryDetail}
              </TraceDescription>
            )}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <Trace className="gap-1.5">
            {compaction && <CompactionRow compaction={compaction} />}

            {/* 首个工具出现前只占一行，避免事件间反复插拔造成纵向跳动 */}
            {processActive && !compaction && tools.length === 0 && (
              <TraceLine status="pending">
                <TraceIcon>
                  <Sparkles />
                </TraceIcon>
                <TraceTitle>正在分析并规划下一步</TraceTitle>
              </TraceLine>
            )}

            {tools.map((tool, i) => (
              <ToolStepRow key={`${tool.name}-${i}`} tool={tool} />
            ))}
          </Trace>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

function CompactionRow({
  compaction,
}: {
  compaction: NonNullable<ProcessingBlock["compaction"]>;
}) {
  const isRunning = compaction.status === "running";
  const isFailed = compaction.status === "failed";
  const label = isRunning
    ? `正在压缩 ${compaction.summarizedCount ?? "…"} 条历史消息`
    : isFailed
      ? `历史压缩失败，已使用完整上下文继续`
      : `已压缩 ${compaction.summarizedCount ?? ""} 条历史消息`;

  const line = (
    <TraceLine status={isRunning ? "running" : isFailed ? "error" : undefined}>
      <TraceIcon>
        {isRunning ? (
          <Loader2 className="animate-spin" />
        ) : isFailed ? (
          <CircleAlert />
        ) : (
          <Archive />
        )}
      </TraceIcon>
      <TraceTitle>{label}</TraceTitle>
    </TraceLine>
  );

  if (isRunning || isFailed || !compaction.summary) return line;

  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="text-xs leading-relaxed whitespace-pre-wrap">
        {sanitizeToolSummary(stripToolProtocolFromAnswer(compaction.summary))}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function ToolStepRow({ tool }: { tool: ToolCallInfo }) {
  const running = tool.status !== "done" && tool.status !== "error";
  const failed = tool.status === "error";

  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine status={running ? "running" : failed ? "error" : undefined}>
          <TraceIcon>
            {running ? (
              <Loader2 className="animate-spin" />
            ) : failed ? (
              <XCircle />
            ) : (
              <Wrench />
            )}
          </TraceIcon>
          <TraceTitle>{getToolLabel(tool.name)}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="space-y-2">
        <ToolPayload label="参数">
          <CodeBlock size="sm" className="bg-muted/30 dark:bg-muted/30">
            <CodeBlockContent wrap>{displayToolArgs(tool.args)}</CodeBlockContent>
          </CodeBlock>
        </ToolPayload>
        {tool.summary && (
          <ToolPayload label="结果摘要">
            <CodeBlock
              size="sm"
              variant={failed ? "destructive" : "default"}
              className={failed ? undefined : "bg-muted/30 dark:bg-muted/30"}
            >
              <CodeBlockContent wrap>{sanitizeToolSummary(tool.summary)}</CodeBlockContent>
            </CodeBlock>
          </ToolPayload>
        )}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function ToolPayload({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <p className="mb-1 font-mono text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
        {label}
      </p>
      {children}
    </div>
  );
}
