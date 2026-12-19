import { runAgentTurn } from '../../lib/agent/loop';
import { isLocalOrigin } from '../../lib/cronAuth';
import { requestUserId } from '../../lib/request-user';

/**
 * 研究 Agent API（spec §10.3 阶段 B）
 *
 * POST /api/agent — 发送消息 { sessionId?, message, stream? }
 * - stream=false（默认）：一轮结束后一次性返回 JSON
 * - stream=true：SSE 流式，事件序列：
 *   context_compact_start / context_compact_end（历史上下文压缩）→ tool_start / tool_end → delta → done
 *   （工具调用步骤的 delta 是短 JSON，前端以 tool_start 事件截断渲染；
 *    answer_reset 表示回喂重试，前端需清空已流出的半截回答）
 *
 * 桌面模式下本端点自行做 Origin 校验(与会话鉴权叠加)：恶意网页可
 * 用简单表单 POST 触发 LLM 调用（每请求工具步数有上限，默认 12）消耗用户额度，非本机
 * Origin（或无 Origin 的浏览器子资源请求）一律拒绝。
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: `Method ${req.method} not allowed` });
  }

  if (process.env.DESKTOP_MODE === '1' && !isLocalOrigin(req.headers.origin, req.headers.host)) {
    return res.status(403).json({ error: 'Forbidden origin' });
  }

  const { sessionId, message, stream, editingId, regenerateFromId, webSearch } = req.body || {};
  const text = typeof message === 'string' ? message.trim() : '';
  if (regenerateFromId == null && !text) {
    return res.status(400).json({ error: 'message 必填' });
  }
  if (text.length > 2000) {
    return res.status(400).json({ error: '消息过长（限 2000 字）' });
  }

  // 非法 sessionId（NaN/0/负数）直接 400，避免把坏值传给 DB
  const sid = sessionId != null ? Number(sessionId) : undefined;
  if (sessionId != null && (!Number.isFinite(sid) || sid <= 0)) {
    return res.status(400).json({ error: 'sessionId 非法' });
  }

  // 编辑重发：必须携带已有 sessionId，且 editingId 为合法消息 id
  const eid = editingId != null ? Number(editingId) : undefined;
  if (editingId != null && (!Number.isInteger(eid) || (eid as number) <= 0)) {
    return res.status(400).json({ error: 'editingId 非法' });
  }
  if (eid != null && sid == null) {
    return res.status(400).json({ error: '编辑重发需要 sessionId' });
  }

  // 重新生成：必须有 sessionId 与合法助手消息 id；与编辑互斥
  const rid = regenerateFromId != null ? Number(regenerateFromId) : undefined;
  if (regenerateFromId != null && (!Number.isInteger(rid) || (rid as number) <= 0)) {
    return res.status(400).json({ error: 'regenerateFromId 非法' });
  }
  if (rid != null && sid == null) {
    return res.status(400).json({ error: '重新生成需要 sessionId' });
  }
  if (rid != null && eid != null) {
    return res.status(400).json({ error: '不能同时编辑与重新生成' });
  }

  const wantsStream = stream === true;
  // 未登录（桌面本地）时为 null，沿用 legacy 全局作用域
  const userId = await requestUserId(req);

  if (!wantsStream) {
    try {
      const result = await runAgentTurn({
        sessionId: sid,
        userMessage: text,
        editingId: eid,
        regenerateFromId: rid,
        webSearch: webSearch === true,
        userId,
      });
      return res.status(200).json(result);
    } catch (error) {
      console.error('[api/agent] POST error:', error);
      const msg = error instanceof Error ? error.message : String(error);
      // 错误时携带已创建的 sessionId：客户端失败重试可续用同一会话（避免孤儿会话）
      const errorSessionId = (error as Error & { sessionId?: number }).sessionId;
      const extra = errorSessionId ? { sessionId: errorSessionId } : {};
      if ((error as { code?: string }).code === 'SESSION_BUSY') {
        return res.status(409).json({ error: msg, ...extra });
      }
      // LLM 未配置是预期内的可恢复错误，返回 503 让前端提示配置
      if (msg.includes('LLM_API_KEY')) return res.status(503).json({ error: msg, ...extra });
      return res.status(500).json({ error: '研究助手暂时不可用，请稍后再试', ...extra });
    }
  }

  // ── SSE 流式 ──
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.flushHeaders?.();

  const send = (event: string, payload: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    const result = await runAgentTurn({
      sessionId: sid,
      userMessage: text,
      editingId: eid,
      regenerateFromId: rid,
      webSearch: webSearch === true,
      userId,
      onEvent: (e) => {
        if (e.type === 'context_compact_start') {
          send('context_compact_start', { messageCount: e.messageCount });
        } else if (e.type === 'context_compact_end') {
          send('context_compact_end', {
            messageCount: e.messageCount,
            summary: e.summary,
            ...(e.failed ? { failed: true } : {}),
          });
        } else if (e.type === 'tool_start') send('tool_start', { tool: e.tool, args: e.args });
        else if (e.type === 'tool_end') send('tool_end', { tool: e.tool, ok: e.ok, summary: e.summary });
        else if (e.type === 'answer_reset') send('answer_reset', {});
        else if (e.type === 'delta') send('delta', { text: e.text });
        else if (e.type === 'done') {
          send('done', {
            sessionId: e.sessionId,
            turnId: e.turnId,
            reply: e.reply,
            steps: e.steps,
            toolLog: e.toolLog,
            truncated: e.truncated,
            userMessageId: e.userMessageId,
            assistantMessageId: e.assistantMessageId,
            stats: e.stats,
          });
        }
      },
    });
    // done 事件已在 loop 内发出；此处兜底关闭流
    void result;
    res.end();
  } catch (error) {
    console.error('[api/agent] SSE error:', error);
    const msg = error instanceof Error ? error.message : String(error);
    const errorSessionId = (error as Error & { sessionId?: number }).sessionId;
    send('error', {
      error: (error as { code?: string }).code === 'SESSION_BUSY'
        ? msg
        : msg.includes('LLM_API_KEY') ? msg : '研究助手暂时不可用，请稍后再试',
      sessionId: errorSessionId ?? null,
    });
    res.end();
  }
}
