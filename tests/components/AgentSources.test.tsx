import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AgentSources } from "../../components/AgentSources";
import { getToolLabel } from "../../lib/agent/tool-labels";
import type { ToolCallInfo } from "../../types/agent-chat";

const doneTool: ToolCallInfo = {
  name: "search_news",
  args: { q: "半导体" },
  status: "done",
  summary: "3 条结果",
};

const failedTool: ToolCallInfo = {
  name: "get_stock_quote",
  args: { symbol: "600519" },
  status: "error",
  summary: "接口超时",
};

describe("AgentSources", () => {
  it("没有已完成/失败的工具时不渲染", () => {
    const { container } = render(
      <AgentSources tools={[{ name: "search_news", args: {}, status: "running" }]} />
    );
    expect(container.firstChild).toBeNull();
  });

  it("默认折叠，点击后列出来源与摘要", () => {
    const { container } = render(<AgentSources tools={[doneTool]} />);
    expect(screen.getByText("来源与工具记录（1）")).toBeInTheDocument();
    expect(screen.queryByText(getToolLabel("search_news"))).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("来源与工具记录（1）"));
    expect(screen.getByText(getToolLabel("search_news"))).toBeInTheDocument();
    expect(screen.getByText(/3 条结果/)).toBeInTheDocument();
    expect(container.querySelector('[data-status="error"]')).toBeNull();
  });

  it("失败的工具行标记 error 状态", () => {
    const { container } = render(<AgentSources tools={[doneTool, failedTool]} />);
    fireEvent.click(screen.getByText("来源与工具记录（2）"));
    expect(screen.getByText(getToolLabel("get_stock_quote"))).toBeInTheDocument();
    expect(container.querySelectorAll('[data-status="error"]').length).toBe(1);
  });
});
