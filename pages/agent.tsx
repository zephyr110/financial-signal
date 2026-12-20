import { useState, useEffect, useRef, useCallback } from "react";
import Head from "next/head";
import type { GetServerSideProps } from "next";
import { MessageSquareText, Send, Loader2, Copy, Check, Share2, Pencil, X, ThumbsUp, ThumbsDown, RefreshCw, Globe, ArrowDown } from "lucide-react";
import { sanitizeAnswerText } from "@/lib/safe-json";
import type { JournalEntry, SourceHealth, ThesisView } from "@/lib/cockpit/types";
import { todayShanghai } from "@/lib/cockpit/format";
import { ensureCockpitDemoSeed } from "@/lib/cockpit/demo";
import { getJournal, getSourceHealth, getTheses } from "@/lib/cockpit/repo";
import { serializable } from "@/lib/cockpit/page-data";
import { ResearchView } from "@/components/cockpit/research-view";
import { ViewTabs } from "@/components/cockpit/view-tabs";
import AppShell from "../components/app-shell";
import SessionSidebarGroup from "../components/SessionSidebarGroup";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentMarkdown } from "@/components/agent-markdown";
import { AgentProcessingBlock } from "@/components/AgentProcessingBlock";
import { AgentSources } from "@/components/AgentSources";
import { BranchSwitcher } from "@/components/BranchSwitcher";
import { looksLikeJson, stripToolProtocolFromAnswer } from "@/lib/agent/format";
import {
  AgentStreamError,
  AGENT_STREAM_ERROR_COPY,
  consumeAgentEventStream,
  toAgentStreamError,
} from "@/lib/agent/sse";
import { historyToChatItems, type ChatItem } from "@/types/agent-chat";
import { useAutosizeTextarea } from "@/hooks/use-autosize-textarea";
import { Button } from "../components/ui/button";
import { Alert, AlertTitle, AlertDescription } from "../components/ui/alert";
import { Hint } from "../components/ui/hint";
import { Textarea } from "../components/ui/textarea";
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageGroup,
} from "../components/ui/message";
import { Bubble, BubbleContent } from "../components/ui/bubble";
import { Marker, MarkerContent } from "../components/ui/marker";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "../components/ui/input-group";
import {
  Trace,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "../components/ui/trace";
import { cn } from "@/lib/utils";
import { CONTENT_GUTTER } from "@/lib/layout-classes";
import { http, HttpError } from "@/lib/http/client";

interface SessionSummary {
  id: number;
  title: string | null;
  created_at: string;
  updated_at: string;
}

const SESSION_STORAGE_KEY = "agent-session-id";

/** 触顶截断后一键续跑的用户消息 */
const CONTINUE_ANALYSIS_MESSAGE =
  "请基于上文已收集的信息继续深入分析，必要时可补充调用工具。";

// 空状态建议问题：点击直接发送
const SUGGESTIONS = [
  "存储涨价链条现在到哪个阶段了？",
  "今天有哪些政策信号？",
  "半导体行业近一周信号强度如何？",
];

function AgentChatPage() {
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatItem[]>([]);
  const [input, setInput] = useState("");
  // 联网搜索：只决定本轮是否注入 web_search 工具；本机偏好跨刷新保留
  const [webSearch, setWebSearch] = useState(false);
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<AgentStreamError | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [query, setQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // 正在编辑的用户消息（仅 hist-* 有数据库 id，可编辑重发）
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  // 已上滑离开底部时显示「回到最新」按钮
  const [showScrollDown, setShowScrollDown] = useState(false);
  // 贴底跟随：内容增长时瞬时钉到底部，用户上滑离开后暂停，回到底部再恢复
  const stickyBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // 分支切换后恢复滚动位置：切换会重载整条可见路径，不能自动甩到底部
  const pendingScrollTopRef = useRef<number | null>(null);
  const skipAutoScrollRef = useRef(false);
  // runTurn 需要撤销乐观消息时的快照，不能依赖异步 state
  const messagesRef = useRef<ChatItem[]>([]);
  const lastTurnRef = useRef<{ text: string; editingId?: string; regenerateFromId?: string } | null>(null);
  // 会话列表请求序号：快速输入时旧请求晚到，不能覆盖新搜索结果
  const sessionReqRef = useRef(0);

  useAutosizeTextarea(inputRef, input, { maxHeight: 200 });

  useEffect(() => {
    try {
      setWebSearch(localStorage.getItem("agent-web-search") === "1");
    } catch {
      // localStorage 不可用时保持默认关闭
    }
  }, []);

  const toggleWebSearch = useCallback(() => {
    setWebSearch((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("agent-web-search", next ? "1" : "0");
      } catch {
        // 忽略持久化失败，仅影响下次打开
      }
      return next;
    });
  }, []);

  // 复制回复文本；短时显示"已复制"反馈
  const copyMessage = useCallback(async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // 剪贴板不可用（非安全上下文等）时静默
    }
  }, []);

  // 单轮反馈：再次点击同一按钮取消；网络失败时回滚选中态
  const sendFeedback = useCallback(async (m: ChatItem, value: "up" | "down") => {
    if (!m.turnId) return;
    const next = m.feedback === value ? null : value;
    setMessages((prev) => prev.map((item) => item.id === m.id ? { ...item, feedback: next } : item));
    try {
      await http.post("/api/agent-feedback", { turnId: m.turnId, feedback: next });
    } catch {
      setMessages((prev) => prev.map((item) => item.id === m.id ? { ...item, feedback: m.feedback ?? null } : item));
    }
  }, []);

  // 分享会话：生成公开只读链接（Web Share API 优先，不支持时降级为复制链接）
  const shareConversation = useCallback(async () => {
    if (!sessionId) return;
    try {
      const data = await http.post<{ path: string }>("/api/agent-share", { sessionId });
      const url = `${window.location.origin}${data.path}`;
      if (typeof navigator !== "undefined" && navigator.share) {
        try {
          await navigator.share({ title: "财经信号会话分享", url });
          return;
        } catch {
          // 用户取消分享等，降级为复制链接
        }
      }
      await copyMessage("share", url);
    } catch {
      // 分享失败静默（无独立错误提示空间）
    }
  }, [sessionId, copyMessage]);

  // 瞬时赋值而非平滑滚动：流式输出几十毫秒更新一次，平滑动画会被反复重启
  const scrollToBottom = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || !stickyBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  // 用户点击「回到最新」：恢复贴底跟随并滚到底部
  const scrollToLatest = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    stickyBottomRef.current = true;
    const reduce =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? "auto" : "smooth" });
    setShowScrollDown(false);
  }, []);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    if (skipAutoScrollRef.current) return;
    scrollToBottom();
  }, [messages, scrollToBottom]);

  // 距底 40px 内视为跟随；用户主动上滑则停止，避免阅读位置被流式输出拽回
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distance < 40) stickyBottomRef.current = true;
      else if (el.scrollTop < lastScrollTopRef.current) stickyBottomRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
      setShowScrollDown(distance >= 40);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // 分支切换重载完成后，把滚动位置还给用户
  useEffect(() => {
    if (pendingScrollTopRef.current == null) return;
    const top = pendingScrollTopRef.current;
    pendingScrollTopRef.current = null;
    requestAnimationFrame(() => {
      if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = top;
      skipAutoScrollRef.current = false;
    });
  }, [messages]);

  const persistSession = useCallback((id: number | null) => {
    try {
      if (id == null) localStorage.removeItem(SESSION_STORAGE_KEY);
      else localStorage.setItem(SESSION_STORAGE_KEY, String(id));
    } catch {
      // 静默降级
    }
  }, []);

  // 会话列表：服务端搜索（标题 + 消息正文）与分页（失败静默，不影响主对话）
  const refreshSessions = useCallback(async (q = "", offset = 0) => {
    const reqId = ++sessionReqRef.current;
    try {
      const params = new URLSearchParams({ limit: "20", offset: String(offset) });
      if (q.trim()) params.set("q", q.trim());
      const data = await http.get<{ sessions?: SessionSummary[]; total?: number }>(`/api/agent-sessions?${params}`);
      if (reqId !== sessionReqRef.current) return;
      const next = data.sessions || [];
      setSessions((prev) => (offset === 0 ? next : [...prev, ...next]));
      setSessionTotal(Number(data.total) || next.length);
    } catch {
      // 静默
    }
  }, []);

  const loadMoreSessions = useCallback(async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      await refreshSessions(query, sessions.length);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, query, sessions.length, refreshSessions]);

  // 加载某会话当前可见分支；silent 用于分支切换后原地刷新
  const loadSession = useCallback(
    async (id: number, opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      if (!silent) {
        setLoadingHistory(true);
        setMessages([]);
        setEditingId(null);
        setEditingDraft("");
        stickyBottomRef.current = true;
        setShowScrollDown(false);
      }
      setError(null);
      setStreamError(null);
      try {
        const data = await http.get<{ messages?: any[]; turns?: any[]; versions?: Record<string, any> }>(
          `/api/agent-sessions?id=${id}`
        );
        setMessages(historyToChatItems(data.messages || [], data.turns || [], data.versions || {}));
        setSessionId(id);
        persistSession(id);
      } catch (error) {
        // 会话不存在（已被删除/数据库重建）：清掉残留缓存，回到新会话状态，避免
        // 后续发送带着失效 sessionId 触发服务端外键错误（500「研究助手暂时不可用」）
        if (error instanceof HttpError && error.status === 404) {
          setSessionId(null);
          persistSession(null);
          setMessages([]);
          return;
        }
        setError("历史会话加载失败，请稍后重试");
      } finally {
        if (!silent) setLoadingHistory(false);
      }
    },
    [persistSession]
  );

  // 搜索词变化：防抖后从服务端重新取第一页（标题与消息正文都可命中）
  useEffect(() => {
    const timer = window.setTimeout(() => void refreshSessions(query, 0), 250);
    return () => window.clearTimeout(timer);
  }, [query, refreshSessions]);

  // 刷新后恢复上次会话：服务端保留完整上下文，续聊不另起孤儿会话
  useEffect(() => {
    try {
      const saved = localStorage.getItem(SESSION_STORAGE_KEY);
      if (saved && /^\d+$/.test(saved)) {
        const id = Number(saved);
        setSessionId(id);
        void loadSession(id);
      }
    } catch {
      // localStorage 不可用（隐私模式等）时静默降级
    }
  }, [refreshSessions, loadSession]);

  const submitMessage = useCallback(
    async (
      textOverride?: string,
      opts?: { editingId?: string; regenerateFromId?: string },
    ) => {
      const text = (textOverride ?? input).trim();
      const editing = opts?.editingId ?? null;
      const regenerating = opts?.regenerateFromId ?? null;
      if ((!text && !regenerating) || loading || switching) return;
      // 用户刚发出消息：即便此前上滑阅读，也回到贴底跟随
      stickyBottomRef.current = true;
      setShowScrollDown(false);
      lastTurnRef.current = { text, ...(opts || {}) };
      setInput("");
      setError(null);
      setStreamError(null);
      setLoading(true);

      const snapshot = messagesRef.current;
      const optimisticId = `local-${Date.now()}`;
      const turnMsgId = `turn-${Date.now()}`;
      setMessages((prev) => {
        let next = prev;
        // 重新生成：先隐藏旧回复，新分支生成后由服务端路径决定显示哪条
        if (regenerating) next = next.filter((m) => m.id !== regenerating);
        else if (!editing) next = [...next, { id: optimisticId, role: "user", content: text }];
        // 单条助手消息：思考块 + 正文共用同一气泡列，避免「回复两次」
        return [
          ...next,
          {
            id: turnMsgId,
            role: "assistant" as const,
            content: "",
            streaming: true,
            processing: { tools: [], active: true, thinking: true },
          },
        ];
      });

      try {
        // SSE 走 raw：保留原始 Response 的状态码与流式 body，交给 consumeAgentEventStream
        const res = await http.raw("/api/agent", {
          method: "POST",
          json: {
            sessionId: sessionId ?? undefined,
            message: text,
            stream: true,
            webSearch,
            editingId: editing ? Number(editing.replace("hist-", "")) : undefined,
            regenerateFromId: regenerating
              ? Number(regenerating.replace("hist-", ""))
              : undefined,
          },
        });

        // 非流式失败响应（400/503/500）→ 与旧逻辑一致处理
        if (!res.ok || !res.body) {
          const data = await res.json().catch(() => ({}));
          // 服务端错误会携带已创建的 sessionId：保留它，失败重试续用同一会话而非创建孤儿会话
          if (data.sessionId) {
            setSessionId(data.sessionId);
            persistSession(data.sessionId);
          }
          if (res.status === 503) {
            setError("研究助手未配置：请在 设置 → 模型 中填写 API Key，或设置 LLM_API_KEY 环境变量。");
          } else {
            setError(data.error || `请求失败（HTTP ${res.status}）`);
          }
          // 移除乐观渲染消息；编辑/重新生成失败时清理本轮助手占位
          if (regenerating) setMessages(snapshot);
          else {
            setMessages((prev) =>
              prev.filter((m) => m.id !== turnMsgId && (editing || m.id !== optimisticId))
            );
          }
          return;
        }

        const contentType = res.headers.get("content-type") || "";
        if (!contentType.includes("text/event-stream")) {
          throw new AgentStreamError("protocol");
        }

        // ── SSE 流式读取：单条 turn 消息承载 processing + 正文 ──
        let streamText = "";
        let doneSessionId: number | null = null;
        let doneUserMessageId: number | null = null;
        let doneAssistantMessageId: number | null = null;

        const updateTurn = (updater: (m: ChatItem) => ChatItem) => {
          setMessages((prev) => prev.map((m) => (m.id === turnMsgId ? updater(m) : m)));
        };

        const handleEvent = (event: string, payload: any) => {
          if (event === "context_compact_start") {
            updateTurn((m) => ({
              ...m,
              processing: {
                tools: m.processing?.tools ?? [],
                active: true,
                thinking: false,
                compaction: {
                  status: "running" as const,
                  summarizedCount: payload.messageCount,
                },
              },
            }));
          } else if (event === "context_compact_end") {
            updateTurn((m) => ({
              ...m,
              processing: {
                tools: m.processing?.tools ?? [],
                active: true,
                thinking: !payload.failed,
                compaction: payload.failed
                  ? {
                      status: "failed" as const,
                      summarizedCount: payload.messageCount,
                    }
                  : {
                      status: "done" as const,
                      summarizedCount: payload.messageCount,
                      summary: payload.summary,
                    },
              },
            }));
          } else if (event === "tool_start") {
            streamText = "";
            updateTurn((m) => ({
              ...m,
              content: "",
              processing: {
                tools: [
                  ...(m.processing?.tools ?? []),
                  {
                    name: payload.tool,
                    args: payload.args || {},
                    status: "running" as const,
                  },
                ],
                active: true,
                thinking: false,
                ...(m.processing?.compaction ? { compaction: m.processing.compaction } : {}),
              },
            }));
          } else if (event === "tool_end") {
            updateTurn((m) => {
              if (!m.processing) return m;
              const tools = [...m.processing.tools];
              for (let i = tools.length - 1; i >= 0; i--) {
                if (tools[i].status !== "done" && tools[i].status !== "error") {
                  tools[i] = {
                    ...tools[i],
                    status: payload.ok ? "done" : "error",
                    summary: payload.summary,
                  };
                  break;
                }
              }
              return {
                ...m,
                processing: { ...m.processing, tools, active: true, thinking: true },
              };
            });
          } else if (event === "answer_reset") {
            // 合规改写或纠错重来：丢弃已流出的半截回答，等新回答重新流式
            streamText = "";
            updateTurn((m) => ({
              ...m,
              content: "",
              streaming: false,
              processing: m.processing
                ? { ...m.processing, active: true, thinking: true }
                : undefined,
            }));
          } else if (event === "delta") {
            const chunk = payload.text || "";
            streamText += chunk;
            // 空/纯空白 delta 不改变状态：否则 thinking 被判 false，折叠块会在
            // “思考中”和“思考过程”之间闪一下、边缘动效随之中断
            if (!chunk.trim()) return;
            const display = stripToolProtocolFromAnswer(streamText);
            const jsonTail =
              looksLikeJson(streamText.trim()) ||
              (streamText.includes("\n") && /"tool"/.test(streamText.split("\n").pop() ?? ""));

            updateTurn((m) => ({
              ...m,
              content: display,
              streaming: true,
              processing: m.processing
                ? {
                    ...m.processing,
                    thinking: jsonTail && !display,
                    active: true,
                  }
                : undefined,
            }));
          } else if (event === "done") {
            doneSessionId = payload.sessionId;
            doneUserMessageId = payload.userMessageId ?? null;
            doneAssistantMessageId = payload.assistantMessageId ?? null;
            const reply = stripToolProtocolFromAnswer(payload.reply || streamText || "");
            const toolLogs: NonNullable<ChatItem["toolLog"]> = payload.toolLog || [];

            updateTurn((m) => {
              const tools = (m.processing?.tools ?? []).map((t, i) => {
                const log = toolLogs[i];
                if (!log || log.name !== t.name) return t;
                return {
                  ...t,
                  status: log.ok ? ("done" as const) : ("error" as const),
                  summary: log.summary || t.summary,
                };
              });
              const compaction = m.processing?.compaction;
              const hasProcessing = tools.length > 0 || compaction;
              return {
                ...m,
                ...(doneAssistantMessageId && (reply || toolLogs.length)
                  ? { id: `hist-${doneAssistantMessageId}` }
                  : {}),
                content: reply,
                streaming: false,
                truncated: Boolean(payload.truncated),
                ...(payload.turnId ? { turnId: payload.turnId } : {}),
                ...(payload.stats ? { stats: payload.stats } : {}),
                processing: hasProcessing
                  ? {
                      tools,
                      active: false,
                      thinking: false,
                      ...(compaction ? { compaction } : {}),
                    }
                  : undefined,
              };
            });

            // 无工具、无压缩也无正文 → 移除空占位
            if (!reply && !payload.toolLog?.length) {
              setMessages((prev) => {
                const turn = prev.find((m) => m.id === turnMsgId);
                if (turn?.processing?.compaction) return prev;
                return prev.filter((m) => m.id !== turnMsgId);
              });
            }
          }
        };

        await consumeAgentEventStream(res.body, handleEvent);

        if (!doneSessionId) throw new AgentStreamError("interrupted");

        setSessionId(doneSessionId);
        persistSession(doneSessionId);

        // 编辑/重新生成后从服务端重载当前分支：版本号与可见路径以树为准
        if (editing || regenerating) {
          await loadSession(doneSessionId, { silent: true });
        } else if (doneUserMessageId) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === optimisticId ? { ...m, id: `hist-${doneUserMessageId}` } : m
            )
          );
        }
        void refreshSessions(query, 0);
      } catch (e) {
        const failure = toAgentStreamError(e);
        console.error("Agent request failed:", failure);
        setStreamError(failure);
        if (regenerating) setMessages(snapshot);
        else {
          setMessages((prev) =>
            prev.filter((m) => m.id !== turnMsgId && (editing || m.id !== optimisticId))
          );
        }
      } finally {
        setLoading(false);
        inputRef.current?.focus();
      }
    },
    // webSearch 必须在依赖里：先输入后开联网再发送时，旧闭包会沿用上次的值
    [input, loading, switching, sessionId, webSearch, persistSession, refreshSessions, query, loadSession]
  );

  // 编辑用户消息重发：本地截断该条之后的全部消息 → 更新内容 → 走编辑重发接口
  const sendEdit = useCallback(
    async (m: ChatItem, draft: string) => {
      const text = draft.trim();
      if (!text || loading || switching) return;
      setEditingId(null);
      setEditingDraft("");
      setMessages((prev) => {
        const idx = prev.findIndex((x) => x.id === m.id);
        if (idx < 0) return prev;
        // 本地先切到新分支视图；服务端成功后按树重载，旧分支仍可切回
        return [...prev.slice(0, idx), { ...prev[idx], content: text }];
      });
      await submitMessage(text, { editingId: m.id });
    },
    [loading, switching, submitMessage]
  );

  // 重新生成最后一条回复：以它所属的用户消息为源，生成兄弟分支
  const regenerateReply = useCallback(
    (m: ChatItem) => {
      if (!m.id.startsWith("hist-") || loading || switching) return;
      void submitMessage("", { regenerateFromId: m.id });
    },
    [loading, switching, submitMessage]
  );

  // 切换消息版本：服务端改选中分支，前端原地重载当前可见路径
  const switchVersion = useCallback(
    async (targetId: string) => {
      if (!sessionId || loading || switching || !targetId.startsWith("hist-")) return;
      setSwitching(true);
      setError(null);
      setStreamError(null);
      pendingScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? null;
      skipAutoScrollRef.current = true;
      stickyBottomRef.current = false;
      try {
        await http.post(
          "/api/agent-branches",
          {
            sessionId,
            messageId: Number(targetId.replace("hist-", "")),
          },
          { fallbackMessage: "切换消息版本失败，请稍后重试" }
        );
        await loadSession(sessionId, { silent: true });
      } catch (e) {
        pendingScrollTopRef.current = null;
        skipAutoScrollRef.current = false;
        setError(e instanceof Error && e.message ? e.message : "切换消息版本失败，请稍后重试");
      } finally {
        setSwitching(false);
      }
    },
    [sessionId, loading, switching, loadSession]
  );

  const retryLastTurn = useCallback(() => {
    const last = lastTurnRef.current;
    if (!last || loading || switching) return;
    void submitMessage(last.text, {
      editingId: last.editingId,
      regenerateFromId: last.regenerateFromId,
    });
  }, [loading, switching, submitMessage]);

  const send = useCallback(() => {
    void submitMessage();
  }, [submitMessage]);

  const newSession = useCallback(() => {
    setSessionId(null);
    persistSession(null);
    setMessages([]);
    setError(null);
    setStreamError(null);
    stickyBottomRef.current = true;
    setShowScrollDown(false);
    lastTurnRef.current = null;
    inputRef.current?.focus();
  }, [persistSession]);

  // 删除历史会话：成功后从列表移除；若删除的是当前会话则回到空状态
  const handleDeleteSession = useCallback(
    async (id: number) => {
      try {
        await http.delete(`/api/agent-sessions?id=${id}`);
      } catch {
        setError("会话删除失败，请稍后重试");
        throw new Error("delete failed");
      }
      setSessions((prev) => prev.filter((s) => s.id !== id));
      if (sessionId === id) newSession();
    },
    [sessionId, newSession]
  );

  // 撤销分享：已发出的旧链接立即失效，之后再次分享会生成新 token
  const handleRevokeShare = useCallback(async (id: number) => {
    try {
      await http.delete(`/api/agent-share?sessionId=${id}`);
    } catch {
      setError("撤销分享失败，请稍后重试");
      throw new Error("revoke failed");
    }
  }, []);

  const handleRenameSession = useCallback(async (id: number, title: string) => {
    try {
      await http.patch(
        `/api/agent-sessions?id=${id}`,
        { title },
        { fallbackMessage: "会话重命名失败，请稍后重试" }
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "会话重命名失败，请稍后重试");
      throw e;
    }
    setSessions((prev) =>
      prev.map((s) => (s.id === id ? { ...s, title } : s))
    );
  }, []);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // 中文输入法组合期间(拼音选词)的 Enter 不应发送
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        send();
      }
    },
    [send]
  );

  const onSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      send();
    },
    [send]
  );

  const isEmpty = messages.length === 0 && !loading && !loadingHistory;
  const lastAssistantIndex = messages.reduce(
    (last, m, index) => (m.role === "assistant" ? index : last),
    -1
  );

  return (
    <>
      <Head>
        <title>研究助手 · 财经信号</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="description" content="AI 研究助手 — 政策、行业、事件线索问答" />
      </Head>

      <AppShell
        title="研究助手"
        scrollable={false}
        sidebarExtra={
          <SessionSidebarGroup
            sessions={sessions}
            currentId={sessionId}
            query={query}
            onQuery={setQuery}
            onSelect={(id) => void loadSession(id)}
            onNew={newSession}
            onDelete={handleDeleteSession}
            onRename={handleRenameSession}
            onRevokeShare={handleRevokeShare}
            hasMore={sessions.length < sessionTotal}
            loadingMore={loadingMore}
            onLoadMore={loadMoreSessions}
          />
        }
      >
        {/* 消息流（自身滚动，输入区贴底）；外层 relative 供「回到最新」按钮悬浮 */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={scrollContainerRef} className="agent-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
            <style jsx global>{`
              /* 滚动条占 6px 布局宽；stable 保证无滚动条时也不跳，输入区右侧据此补 6px */
              .agent-scroll { scrollbar-gutter: stable; }
              .agent-scroll::-webkit-scrollbar { width: 6px; }
              .agent-scroll::-webkit-scrollbar-thumb {
                background: var(--border);
                border-radius: 3px;
              }
              .agent-scroll::-webkit-scrollbar-track { background: transparent; }
            `}</style>

            <header className={cn("flex shrink-0 flex-col gap-2 pb-2 pt-page-top", CONTENT_GUTTER)}>
              <h1 className="sr-only">研究助手</h1>
              <ViewTabs
                label="研究视图"
                tabs={[
                  { href: "/agent", label: "助手问答", current: true },
                  { href: "/agent?tab=research", label: "论点与日记", current: false },
                ]}
              />
              <p className="max-w-2xl text-body-sm leading-5 text-muted-foreground">
                基于已入库的真实信号，回答政策、行业与事件问题
              </p>
            </header>

            {/* 内容区与投研台同宽；空对话时整列垂直居中提示块 */}
            <div
              className={cn(
                "w-full pt-6 pb-page-bottom",
                CONTENT_GUTTER,
                (isEmpty || loadingHistory) && "flex flex-1 flex-col items-center justify-center"
              )}
            >
              {error && (
                <Alert variant="destructive" className="mb-5">
                  <AlertTitle>请求失败</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              {streamError && (
                <Alert variant="destructive" className="mb-5">
                  <AlertTitle>{AGENT_STREAM_ERROR_COPY[streamError.kind].title}</AlertTitle>
                  <AlertDescription>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {streamError.detail || AGENT_STREAM_ERROR_COPY[streamError.kind].description}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={retryLastTurn}
                        disabled={loading || switching}
                      >
                        <RefreshCw />
                        重试
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              )}

              <MessageGroup className="gap-5">
              {loadingHistory && (
                <div className="flex items-center justify-center text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span className="ml-2 text-caption">正在加载会话…</span>
                </div>
              )}

              {isEmpty && (
                <div className="w-full text-center">
                  <span className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
                    <MessageSquareText className="h-6 w-6" />
                  </span>
                  <p className="type-item-title">想研究点什么？</p>
                  <p className="mt-1 text-caption text-muted-foreground">
                    可以试试下方推荐问题，或直接输入你的问题
                  </p>
                </div>
              )}

              {messages.map((m, index) => {
                if (m.role === "system") {
                  return (
                    <Marker key={m.id} variant="separator" role="status" className="py-1 text-caption">
                      <MarkerContent>{sanitizeAnswerText(m.content)}</MarkerContent>
                    </Marker>
                  );
                }

                if (m.role === "assistant") {
                  const processing =
                    m.processing ??
                    (m.toolCall
                      ? { tools: [m.toolCall], active: false, thinking: false }
                      : undefined);
                  const showProcessing =
                    processing &&
                    (processing.active ||
                      processing.thinking ||
                      processing.tools.length > 0 ||
                      processing.compaction);
                  const hasContent = Boolean(m.content.trim());

                  if (!showProcessing && !hasContent) return null;
                  const copied = copiedId === m.id;

                  return (
                    <Message key={m.id} className="items-start gap-3">
                      <MessageAvatar className="min-w-0 self-start group-has-data-[slot=message-footer]/message:translate-y-0">
                        <AgentAvatar />
                      </MessageAvatar>
                      {/* w-full 固定列宽：否则列按内容收缩，思考期间折叠块宽度会随标签在
                          “思考中/正在调用工具”之间反复伸缩，答案流式时又跳到正文宽度 */}
                      <MessageContent className="max-w-[85%] gap-2.5 xl:max-w-[960px]">
                        {showProcessing && processing && (
                          <AgentProcessingBlock processing={processing} />
                        )}
                        {hasContent && (
                          <>
                            <AgentMarkdown content={m.content} streaming={Boolean(m.streaming)} />
                            <AgentSources tools={processing?.tools ?? []} />
                            {m.truncated && !loading && !switching && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="w-fit"
                                onClick={() => void submitMessage(CONTINUE_ANALYSIS_MESSAGE)}
                              >
                                继续分析
                              </Button>
                            )}
                            {!m.streaming && (
                              <MessageFooter className="gap-0.5 px-0">
                                {m.versions && (
                                  <BranchSwitcher
                                    versions={m.versions}
                                    disabled={loading || switching}
                                    onSelect={(id) => void switchVersion(id)}
                                    className="mr-1"
                                  />
                                )}
                                <Hint content={copied ? "已复制" : "复制回复"}>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    onClick={() => void copyMessage(m.id, sanitizeAnswerText(m.content))}
                                    aria-label={copied ? "已复制回复" : "复制回复"}
                                  >
                                    {copied ? <Check className="text-positive" /> : <Copy />}
                                  </Button>
                                </Hint>
                                {index === lastAssistantIndex &&
                                  m.id.startsWith("hist-") && (
                                    <Hint content="重新生成">
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-sm"
                                        onClick={() => regenerateReply(m)}
                                        disabled={loading || switching}
                                        aria-label="重新生成回复"
                                      >
                                        <RefreshCw />
                                      </Button>
                                    </Hint>
                                  )}
                                <Hint content={copiedId === "share" ? "已复制链接" : "生成会话分享链接"}>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    onClick={() => void shareConversation()}
                                    aria-label="分享会话"
                                  >
                                    {copiedId === "share" ? (
                                      <Check className="text-positive" />
                                    ) : (
                                      <Share2 />
                                    )}
                                  </Button>
                                </Hint>
                                {m.turnId && (
                                  <>
                                    <Hint content="回答有帮助">
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-sm"
                                        onClick={() => void sendFeedback(m, "up")}
                                        aria-label="回答有帮助"
                                        aria-pressed={m.feedback === "up"}
                                        className={cn(m.feedback === "up" && "text-positive")}
                                      >
                                        <ThumbsUp />
                                      </Button>
                                    </Hint>
                                    <Hint content="回答需改进">
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-sm"
                                        onClick={() => void sendFeedback(m, "down")}
                                        aria-label="回答需改进"
                                        aria-pressed={m.feedback === "down"}
                                        className={cn(m.feedback === "down" && "text-destructive")}
                                      >
                                        <ThumbsDown />
                                      </Button>
                                    </Hint>
                                  </>
                                )}
                              </MessageFooter>
                            )}
                          </>
                        )}
                      </MessageContent>
                    </Message>
                  );
                }

                // 仅带数据库 id 的历史消息可编辑（乐观/流式消息等服务端落库后替换为 hist-*）
                const editable = m.id.startsWith("hist-");
                const isEditing = editingId === m.id;
                const copied = copiedId === m.id;
                return (
                  <Message key={m.id} align="end" className="gap-3">
                    <MessageContent className="max-w-[85%] items-end gap-1.5 xl:max-w-[960px]">
                      <Bubble
                        align="end"
                        variant="muted"
                        className={cn("max-w-full", isEditing && "w-full")}
                      >
                        <BubbleContent className={cn(isEditing && "w-full")}>
                          {isEditing ? (
                            <div className="flex flex-col">
                              <Textarea
                                value={editingDraft}
                                onChange={(e) => setEditingDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                  if (e.key === "Enter" && !e.shiftKey) {
                                    e.preventDefault();
                                    void sendEdit(m, editingDraft);
                                  } else if (e.key === "Escape") {
                                    setEditingId(null);
                                    setEditingDraft("");
                                  }
                                }}
                                rows={Math.max(2, m.content.split("\n").length)}
                                maxLength={2000}
                                autoFocus
                                className="min-h-0 resize-y border-0 bg-transparent px-0 py-0 text-foreground shadow-none focus-visible:ring-0"
                              />
                              <div className="mt-2 flex items-center justify-end gap-1.5">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => {
                                    setEditingId(null);
                                    setEditingDraft("");
                                  }}
                                >
                                  <X />
                                  取消
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  onClick={() => void sendEdit(m, editingDraft)}
                                  disabled={loading || !editingDraft.trim()}
                                >
                                  <Send />
                                  发送
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <div className="whitespace-pre-wrap">{m.content}</div>
                          )}
                        </BubbleContent>
                      </Bubble>
                      {!isEditing && (
                        <MessageFooter className="gap-0.5 px-0">
                          {m.versions && (
                            <BranchSwitcher
                              versions={m.versions}
                              disabled={loading || switching}
                              onSelect={(id) => void switchVersion(id)}
                              className="mr-1"
                            />
                          )}
                          {editable && (
                            <Hint content="编辑消息">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                onClick={() => {
                                  setEditingDraft(m.content);
                                  setEditingId(m.id);
                                }}
                                disabled={loading || switching}
                                aria-label="编辑消息"
                              >
                                <Pencil />
                              </Button>
                            </Hint>
                          )}
                          <Hint content={copied ? "已复制" : "复制消息"}>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => void copyMessage(m.id, m.content)}
                              aria-label={copied ? "已复制消息" : "复制消息"}
                            >
                              {copied ? <Check className="text-positive" /> : <Copy />}
                            </Button>
                          </Hint>
                        </MessageFooter>
                      )}
                    </MessageContent>
                  </Message>
                );
              })}

              {loading && !messages.some((m) => m.processing?.active) && (
                <Message className="items-start gap-3">
                  <MessageAvatar className="min-w-0 self-start">
                    <AgentAvatar />
                  </MessageAvatar>
                  <MessageContent>
                    <Trace>
                      <TraceLine status="running" className="min-h-7">
                        <TraceIcon>
                          <Loader2 className="animate-spin" />
                        </TraceIcon>
                        <TraceTitle className="font-medium">正在连接…</TraceTitle>
                      </TraceLine>
                    </Trace>
                  </MessageContent>
                </Message>
              )}
              </MessageGroup>{/* 消息列表 */}
              </div>{/* 消息流内容列 */}
          </div>{/* agent-scroll 滚动区 */}
          {messages.length > 0 && (
            <Button
              type="button"
              variant="secondary"
              size="icon-sm"
              aria-label="回到最新消息"
              aria-hidden={!showScrollDown}
              tabIndex={showScrollDown ? 0 : -1}
              data-active={showScrollDown}
              onClick={scrollToLatest}
              className={cn(
                "absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full border border-border bg-background shadow-sm transition-[translate,scale,opacity] duration-200 hover:bg-muted",
                showScrollDown
                  ? "scale-100 opacity-100"
                  : "pointer-events-none translate-y-2 scale-95 opacity-0",
              )}
            >
              <ArrowDown className="size-4" />
            </Button>
          )}
        </div>{/* agent-scroll 外层 relative */}

            {/* 输入区：与消息流内容列对齐；右侧多 6px 抵掉滚动条占位 */}
            <div className="shrink-0 bg-background pb-panel pl-gutter pr-[calc(var(--spacing-gutter)+6px)] pt-head">
              <div className="mx-auto w-full sm:w-1/2">
                {isEmpty && (
                  <div className="mb-2 flex flex-wrap gap-2">
                    {SUGGESTIONS.map((q) => (
                      <Button
                        key={q}
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                        onClick={() => void submitMessage(q)}
                        disabled={loading || switching}
                      >
                        {q}
                      </Button>
                    ))}
                  </div>
                )}
                <form onSubmit={onSubmit}>
                  <InputGroup className="rounded-hero bg-card p-2 shadow-sm dark:bg-card">
                    <InputGroupTextarea
                      ref={inputRef}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={onKeyDown}
                      placeholder="询问政策影响、行业趋势、事件进展…（Enter 发送，Shift+Enter 换行）"
                      rows={3}
                      maxLength={2000}
                      className="max-h-[200px] min-h-20 overflow-hidden px-2 py-1.5 text-base md:text-sm"
                    />
                    <InputGroupAddon align="block-end" className="gap-1.5 px-1 pb-0 pt-1">
                      <Hint content="开启后本轮可联网检索最新的财经新闻、行情与政策">
                        <InputGroupButton
                          size="sm"
                          onClick={toggleWebSearch}
                          aria-pressed={webSearch}
                          className={cn(
                            "h-8 shrink-0 gap-1.5 rounded-control px-2.5 text-caption",
                            webSearch && "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary",
                          )}
                        >
                          <Globe className="size-4" />
                          联网
                        </InputGroupButton>
                      </Hint>
                      <InputGroupButton
                        type="submit"
                        size="icon-sm"
                        variant="default"
                        className="ml-auto size-9 rounded-control"
                        disabled={loading || loadingHistory || switching || !input.trim()}
                        aria-label="发送"
                      >
                        <Send className="size-4" />
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </form>
                <p className="mt-2.5 px-1 text-center text-caption text-muted-foreground">
                  回答由 AI 基于已入库信号整理，仅供参考，不构成投资建议
                </p>
              </div>
            </div>
      </AppShell>
    </>
  );
}

interface AgentPageProps {
  tab?: "chat" | "research";
  theses?: ThesisView[];
  journal?: JournalEntry[];
  sourceHealth?: SourceHealth[];
  today?: string;
  editing?: ThesisView;
  loadError?: string;
}

// 问答 tab 保持纯客户端；只有论点 tab 需要读库，避免每次打开聊天都多一次查询。
export const getServerSideProps: GetServerSideProps<AgentPageProps> = async (context) => {
  const tabQuery = context.query.tab;
  const research = tabQuery === "research" || (Array.isArray(tabQuery) && tabQuery.includes("research"));
  if (!research) {
    return { props: { tab: "chat" } };
  }
  try {
    if (process.env.COCKPIT_DEMO === "1") await ensureCockpitDemoSeed();
    const [theses, journal, sourceHealth] = await Promise.all([
      getTheses(),
      getJournal(30),
      getSourceHealth(),
    ]);
    const editId = typeof context.query.edit === "string" ? context.query.edit : "";
    const editing = editId ? theses.find((thesis) => thesis.id === editId) : undefined;
    return {
      props: serializable({
        tab: "research" as const,
        theses,
        journal,
        sourceHealth,
        today: todayShanghai(),
        editing,
      }),
    };
  } catch (err) {
    console.error("[agent/research]", err instanceof Error ? err.message : err);
    return {
      props: {
        tab: "research" as const,
        theses: [],
        journal: [],
        sourceHealth: [],
        today: todayShanghai(),
        loadError: "研究数据暂时不可用，请稍后刷新。",
      },
    };
  }
};

export default function AgentPage(props: AgentPageProps) {
  if (props.tab === "research") {
    return (
      <ResearchView
        theses={props.theses ?? []}
        journal={props.journal ?? []}
        sourceHealth={props.sourceHealth ?? []}
        today={props.today ?? todayShanghai()}
        editing={props.editing}
        loadError={props.loadError}
      />
    );
  }
  return <AgentChatPage />;
}
