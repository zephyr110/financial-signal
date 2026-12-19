"use client";

import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from "@/components/ui/code-block";

/** 递归提取代码块纯文本（供复制按钮用）。 */
function extractText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return extractText(node.props.children);
  }
  return "";
}

/**
 * 助手回复中的代码块（AI Elements Code Block 结构）：顶栏语言标签 + 复制按钮 + 可滚动内容区。
 * 官方高亮依赖 shiki，这里保持纯文本不引入额外依赖。
 */
export default function AgentCodeBlock({ lang, children }) {
  return (
    <CodeBlock size="sm" className="my-2 bg-muted/30 dark:bg-muted/30">
      <CodeBlockHeader className="pb-1">
        <CodeBlockTitle className="font-mono text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          {lang || "code"}
        </CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={extractText(children).trim()} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent>{children}</CodeBlockContent>
    </CodeBlock>
  );
}
