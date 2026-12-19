import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AgentProcessingBlock } from "../../components/AgentProcessingBlock";
import { getToolLabel } from "../../lib/agent/tool-labels";
import type { ProcessingBlock } from "../../types/agent-chat";

const thinkingOnly: ProcessingBlock = { tools: [], active: true, thinking: true };

const runningTool: ProcessingBlock = {
  tools: [{ name: "search_news", args: { q: "半导体" }, status: "running" }],
  active: true,
  thinking: false,
};

const completedTool: ProcessingBlock = {
  tools: [
    { name: "search_news", args: { q: "半导体" }, status: "done", summary: "3 条结果" },
  ],
  active: false,
  thinking: false,
};

const answering: ProcessingBlock = {
  tools: [
    { name: "search_news", args: { q: "半导体" }, status: "done", summary: "3 条结果" },
  ],
  active: true,
  thinking: false,
};

const partialFailure: ProcessingBlock = {
  tools: [
    { name: "search_news", args: { q: "半导体" }, status: "done", summary: "3 条结果" },
    { name: "get_stock_quote", args: { symbol: "600519" }, status: "error", summary: "接口超时" },
  ],
  active: false,
  thinking: false,
};

const allFailed: ProcessingBlock = {
  tools: [
    { name: "search_news", args: { q: "半导体" }, status: "error", summary: "接口超时" },
  ],
  active: false,
  thinking: false,
};

const toolLabel = getToolLabel("search_news");

describe("AgentProcessingBlock", () => {
  it("进行中默认折叠，并带思考动效（不自动展开）", () => {
    const { container } = render(<AgentProcessingBlock processing={thinkingOnly} />);
    expect(screen.getByText("思考中")).toBeInTheDocument();
    expect(screen.queryByText("正在分析并规划下一步")).not.toBeInTheDocument();
    expect(container.querySelector('[data-status="running"]')).not.toBeNull();
    expect(container.querySelector(".animate-bounce")).toBeNull();
  });

  it("进行中点击摘要行才显示工具步骤", () => {
    const { container } = render(<AgentProcessingBlock processing={runningTool} />);
    expect(screen.getByText("正在调用工具")).toBeInTheDocument();
    expect(screen.queryByText(toolLabel)).not.toBeInTheDocument();
    expect(container.querySelector('[data-status="running"]')).not.toBeNull();

    fireEvent.click(screen.getByText("正在调用工具"));
    expect(screen.getByText(toolLabel)).toBeInTheDocument();
  });

  it("回答流式输出期间不再显示思考中与动效", () => {
    const { container } = render(<AgentProcessingBlock processing={answering} />);
    expect(screen.getByText("已调用 1 个工具")).toBeInTheDocument();
    expect(screen.queryByText("思考中")).not.toBeInTheDocument();
    expect(container.querySelector('[data-status="running"]')).toBeNull();
  });

  it("历史（已完成）轮次默认折叠，且不再显示思考动效", () => {
    const { container } = render(<AgentProcessingBlock processing={completedTool} />);
    expect(screen.getByText("已调用 1 个工具")).toBeInTheDocument();
    expect(screen.queryByText(toolLabel)).not.toBeInTheDocument();
    expect(container.querySelector('[data-status="running"]')).toBeNull();
  });

  it("点击摘要行可手动展开查看详情", () => {
    render(<AgentProcessingBlock processing={completedTool} />);
    fireEvent.click(screen.getByText("已调用 1 个工具"));
    expect(screen.getByText(toolLabel)).toBeInTheDocument();
    // 工具参数默认收起，再点工具行才显示结果摘要
    fireEvent.click(screen.getByText(toolLabel));
    expect(screen.getByText("3 条结果")).toBeInTheDocument();
  });

  it("未手动操作时，轮次结束保持折叠", () => {
    const { rerender } = render(<AgentProcessingBlock processing={runningTool} />);
    expect(screen.queryByText(toolLabel)).not.toBeInTheDocument();

    rerender(<AgentProcessingBlock processing={completedTool} />);
    expect(screen.getByText("已调用 1 个工具")).toBeInTheDocument();
    expect(screen.queryByText(toolLabel)).not.toBeInTheDocument();
  });

  it("部分工具失败时摘要行不标错，仅详情标失败数", () => {
    const { container } = render(<AgentProcessingBlock processing={partialFailure} />);
    expect(screen.getByText("已调用 2 个工具")).toBeInTheDocument();
    expect(screen.getByText("1 完成 · 1 失败")).toBeInTheDocument();
    expect(container.querySelector('[data-status="error"]')).toBeNull();
  });

  it("全部工具失败时摘要行标 error", () => {
    const { container } = render(<AgentProcessingBlock processing={allFailed} />);
    expect(screen.getByText("已调用 1 个工具")).toBeInTheDocument();
    expect(screen.getByText("1 失败")).toBeInTheDocument();
    expect(container.querySelector('[data-status="error"]')).not.toBeNull();
  });

  it("用户手动展开后，轮次结束不会自动收起", () => {
    const { rerender } = render(<AgentProcessingBlock processing={runningTool} />);
    fireEvent.click(screen.getByText("正在调用工具"));
    expect(screen.getByText(toolLabel)).toBeInTheDocument();

    rerender(<AgentProcessingBlock processing={completedTool} />);
    expect(screen.getByText("已调用 1 个工具")).toBeInTheDocument();
    expect(screen.getByText(toolLabel)).toBeInTheDocument();
  });
});
