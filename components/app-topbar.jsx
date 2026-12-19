import { Loader2, Newspaper, RefreshCw } from "lucide-react";
import { SidebarTrigger } from "./ui/sidebar";
import { Button } from "./ui/button";
import { Hint } from "./ui/hint";
import { Separator } from "./ui/separator";
import { cn } from "@/lib/utils";
import { NotificationBell } from "./cockpit/notification-bell";

/**
 * 右侧列顶栏：左侧触发按钮（折叠 rail / 移动端抽屉）+ 页面标题 + 右侧操作区。
 * 位于滚动容器之外，固定高度，无 sticky/滚动监听。
 */
export default function AppTopbar({ title, subtitle = null, actions = null }) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border/70 bg-background px-4 sm:px-6">
      {/* 交互色：默认 muted，hover 高亮 + accent 底，与刷新按钮一致 */}
      <SidebarTrigger
        className="-ml-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        aria-label="切换侧栏"
      />
      <div className="flex min-w-0 items-center gap-2">
        {/* 顶栏标题用 p：页面内容区有自己的 h1，避免每页双 h1（SEO/层级） */}
        <p className="truncate text-title-sm font-semibold leading-5 tracking-tight text-foreground">{title}</p>
        {subtitle && (
          <>
            {/* 竖分割线默认 self-stretch，会顶对齐；改回与标题、副标题同心 */}
            <Separator
              orientation="vertical"
              className="hidden md:block h-3.5 self-center!"
            />
            <span className="hidden md:inline truncate text-body-sm text-muted-foreground">
              {subtitle}
            </span>
          </>
        )}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {actions}
        <NotificationBell />
      </div>
    </header>
  );
}

export function TopbarRefreshButton({ onClick, refreshing, label = "刷新数据" }) {
  return (
    <Hint content={label}>
      {/* 刷新是零参动作：透传 click 事件会被调用方误当作 AbortSignal 传给 fetch */}
      <Button
        variant="ghost"
        size="icon"
        onClick={() => onClick?.()}
        disabled={refreshing}
        className={cn(
          "text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
          !refreshing && "active:scale-95"
        )}
        aria-label={label}
      >
        <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} />
      </Button>
    </Hint>
  );
}

export function TopbarIngestButton({ onClick, busy, label = "抓取并分析新闻" }) {
  return (
    <Hint content={label}>
      <Button
        variant="ghost"
        size="icon"
        onClick={() => onClick?.()}
        disabled={busy}
        className={cn(
          "text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
          !busy && "active:scale-95"
        )}
        aria-label={label}
      >
        {busy ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Newspaper className="h-4 w-4" />
        )}
      </Button>
    </Hint>
  );
}
