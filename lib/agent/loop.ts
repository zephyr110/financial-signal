/**
 * 研究 Agent — ReactLoop 执行循环（spec §10.3 阶段 B）
 *
 * Mini-Agent 式循环 + "prompt 内 JSON 工具协议"：
 *   1. 用户消息入库，加载会话上下文（含自动压缩）
 *   2. 组装 messages → LLM
 *   3. 输出为 `{"tool":"<name>","args":{...}}` → 执行工具 → 结果回喂 → 回到 2
 *   4. 输出为纯文本 → 视为最终回答，入库并返回
 * 循环全程持久化（模型可见即记录，spec §10.2 原则2）。
 */
import {
  appendAgentMessage,
  createAgentSession,
  touchAgentSession,
  forkAgentUserMessage,
  getAgentRegenerateSource,
  logEvent,
  agentSessionExists,
  EVENT_TYPES,
  startAgentTurn,
  recordAgentTurnUsage,
  finishAgentTurn,
} from '../db';
import { chatCompletion } from '../llm/client';
import { getEffectiveLlmConfig, PRICING } from '../llm/config';
import type { AgentTurnResult } from './types';
import { getTool, buildToolPrompt } from './tools';
import { loadAgentContext, estimateContextTokens, loadAgentMemoryPrompt } from './session';
import { loadPersonalContextPrompt } from './personal-context';
import { looksLikeJson, parseJsonLike, formatFinalAnswer, hasToolProtocolTokens, hasPartialToolProtocolToken, parseToolMarkupCalls, stripToolProtocolFromAnswer, validateToolArgs } from './format';
import { getAgentMaxSteps, MAX_CORRECTION_STEPS } from './limits';
import { AGENT_SYSTEM_PROMPT, buildAgentSystemPrompt } from './prompts';
import { acquireAgentSessionLock } from './lock';
import { findActionableTradeInstruction } from '../cockpit/validators';
import { sanitizeErrorMessage, sanitizeToolSummary } from '../safe-json';

export { AGENT_SYSTEM_PROMPT } from './prompts';

/** 工具结果文本长度上限（防止工具输出撑爆上下文） */
const TOOL_RESULT_MAX_CHARS = 3000;

const TRUNCATED_REPLY_PREFIX =
  '> 本轮工具调用较多，以下为基于已收集信息的总结。如需继续深入，请点击「继续分析」或追问。';

const COMPLIANCE_FEEDBACK =
  '【合规】回答中的交易建议或操作指令缺少明确的、基于数据分析的依据（如具体指标、数值与来源），或包含收益承诺。请补充可核验的数据依据与验证/失效条件、风险提示；没有数据依据时不要给出买入/卖出/加仓/目标价等指令，改为研究层面的趋势阶段、关注方向与验证条件。';

// prompt 正文在 ./prompts 的 registry 中，改措辞需递增版本。

import { tryParseToolCalls } from './tool-call';
export { tryParseToolCall } from './tool-call';

export interface RunTurnOptions {
  sessionId?: number;
  /** 当前登录账号；null/未提供时沿用 legacy 全局作用域 */
  userId?: number | null;
  userMessage: string;
  /** 编辑重发：在源用户消息下插入兄弟分支，旧分支保留可切回 */
  editingId?: number;
  /** 重新生成：以该助手回复所属的用户消息为源，生成兄弟回复 */
  regenerateFromId?: number;
  /** 本轮是否启用联网搜索（决定是否向模型暴露 web_search 工具） */
  webSearch?: boolean;
  /** SSE 流式事件回调（tool_start / tool_end / delta / done） */
  onEvent?: (event: AgentTurnEvent) => void;
}

export type AgentTurnEvent =
  | { type: 'context_compact_start'; messageCount: number }
  | { type: 'context_compact_end'; messageCount: number; summary: string; failed?: boolean }
  | { type: 'tool_start'; tool: string; args: Record<string, unknown> }
  | { type: 'tool_end'; tool: string; ok: boolean; summary: string }
  /** 回喂重试前丢弃已流出的半截回答，前端清空当前正文重新流式 */
  | { type: 'answer_reset' }
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      sessionId: number;
      turnId: string | null;
      reply: string;
      steps: number;
      toolLog: AgentTurnResult['toolLog'];
      truncated: boolean;
      userMessageId: number;
      assistantMessageId: number;
      stats: AgentTurnStats;
    };

export interface AgentTurnStats {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costMicros: number;
  contextTokens: number;
  compacted: boolean;
}

function usageStats(usage: unknown): { prompt: number; completion: number; cached: number } {
  const u = (usage || {}) as Record<string, unknown>;
  const prompt = Number(u.prompt_tokens || 0);
  const completion = Number(u.completion_tokens || 0);
  const cached =
    Number((u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens || 0) ||
    Number(u.prompt_cache_hit_tokens || 0);
  return {
    prompt: Number.isFinite(prompt) ? prompt : 0,
    completion: Number.isFinite(completion) ? completion : 0,
    cached: Number.isFinite(cached) ? cached : 0,
  };
}

/**
 * 执行一轮研究对话：入库 → 循环 → 持久化。
 * 无 sessionId 时自动创建新会话。
 *
 * 流式：opts.onEvent 提供后，工具调用与最终回答的生成过程实时推送
 * （最终回答经 chatCompletion stream 逐字回调）。
 */
export async function runAgentTurn(
  input: RunTurnOptions,
): Promise<AgentTurnResult & { sessionId: number; turnId: string | null; stats: AgentTurnStats }> {
  const { apiKey, model: configuredModel } = await getEffectiveLlmConfig();
  if (!apiKey) {
    throw new Error(
      'LLM_API_KEY not configured. Set the LLM_API_KEY environment variable or configure it in 设置 → 模型.'
    );
  }

  // 防御悬空 sessionId：浏览器 localStorage 可能缓存了已删除的会话。直接使用会在
  // 插入消息时触发外键约束错误（SQLITE_CONSTRAINT）→ 500。静默回退为新建会话，
  // 前端拿到新 sessionId 后自动续用，用户无感。
  let opts = input;
  if (opts.sessionId != null) {
    const exists = await agentSessionExists(opts.sessionId, opts.userId);
    if (!exists) {
      console.warn(`[agent] session ${opts.sessionId} not found, falling back to a new session`);
      opts = { ...opts, sessionId: undefined };
    }
  }

  const emit = opts.onEvent ?? (() => {});
  // 流式回答的 delta 透出守卫：工具调用 JSON 与协议标记在完整返回前不透出，
  // 避免前端出现半截 {"tool":...} 文本；正文若有前置说明，之前的 delta 已正常发出
  const streamDelta = (state: { buffer: string }, text: string) => {
    state.buffer += text;
    if (looksLikeJson(state.buffer.trim())) return;
    if (hasToolProtocolTokens(state.buffer)) return;
    // 标记可能被拆成多个 delta（如 <||DS），补全前同样不能透出
    if (hasPartialToolProtocolToken(state.buffer)) return;
    emit({ type: 'delta', text });
  };
  const resetAnswer = () => emit({ type: 'answer_reset' });
  const toolScope = { webSearch: opts.webSearch === true };

  let sessionId: number;
  try {
    sessionId = opts.sessionId ?? (await createAgentSession(opts.userMessage.slice(0, 20), opts.userId));
    const release = await acquireAgentSessionLock(sessionId);
    let turnId: string | null = null;
    let turnStatus: 'succeeded' | 'failed' = 'failed';
    let turnError: string | null = null;
    let model = configuredModel;
    let compacted = false;
    let contextTokens = 0;
    const stats: AgentTurnStats = {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      costMicros: 0,
      contextTokens: 0,
      compacted: false,
    };
    const maxToolSteps = getAgentMaxSteps();
    const toolLog: AgentTurnResult['toolLog'] = [];
    const turnMessages: { role: 'user' | 'assistant'; content: string }[] = [];
    let toolSteps = 0;
    let corrections = 0;
    let llmCalls = 0;
    /** 工具步 + 纠错 + 触顶总结，硬顶防失控 */
    const maxLlmCalls = maxToolSteps + MAX_CORRECTION_STEPS + 2;
    let reply = '';

    const recordCall = async (result: { usage?: unknown; model?: string }, latencyMs: number) => {
      const u = usageStats(result.usage);
      model = result.model || model;
      stats.promptTokens += u.prompt;
      stats.completionTokens += u.completion;
      stats.cachedTokens += u.cached;
      stats.costMicros += u.prompt * PRICING.inputPerMillion + u.completion * PRICING.outputPerMillion;
      if (!turnId) return;
      await recordAgentTurnUsage({
        turnId,
        model,
        promptTokens: u.prompt,
        completionTokens: u.completion,
        costMicros: u.prompt * PRICING.inputPerMillion + u.completion * PRICING.outputPerMillion,
        latencyMs,
      }).catch((err) => console.warn('[agent] usage telemetry failed:', (err as Error).message));
    };

    const finishTurn = async () => {
      if (!turnId) return;
      stats.contextTokens = contextTokens;
      stats.compacted = compacted;
      await finishAgentTurn(turnId, {
        status: turnStatus,
        model,
        promptTokens: stats.promptTokens,
        completionTokens: stats.completionTokens,
        cachedTokens: stats.cachedTokens,
        costMicros: stats.costMicros,
        contextTokens,
        compacted,
        toolCalls: toolLog.length,
        steps: llmCalls,
        errorMessage: turnError,
      }).catch((err) => console.warn('[agent] turn finalize failed:', (err as Error).message));
    };

    try {
    // 先确定本轮的用户消息节点：普通发送追加到可见叶子；编辑插入兄弟分支；
    // 重新生成复用源用户消息，只截取到该消息的上下文。
    let userMessage = opts.userMessage;
    let userMessageId: number;
    if (opts.regenerateFromId != null) {
      const source = await getAgentRegenerateSource(sessionId, opts.regenerateFromId);
      if (!source) throw new Error('要重新生成的回复不存在或不在当前分支上');
      userMessageId = source.id;
      userMessage = source.content;
    } else if (opts.editingId != null) {
      const forkedId = await forkAgentUserMessage(sessionId, opts.editingId, opts.userMessage);
      if (forkedId == null) throw new Error('要编辑的消息不存在或不属于当前会话');
      userMessageId = forkedId;
      await touchAgentSession(sessionId, opts.userMessage.slice(0, 20));
    } else {
      userMessageId = await appendAgentMessage(sessionId, 'user', opts.userMessage);
      if (opts.sessionId != null) {
        await touchAgentSession(sessionId, opts.userMessage.slice(0, 20));
      }
    }
    let branchParentId = userMessageId;
    await logEvent(EVENT_TYPES.AGENT_QUERY, { entityId: sessionId, payload: { message: userMessage.slice(0, 100) } });
    turnId = await startAgentTurn(sessionId, model).catch((err) => {
      console.warn('[agent] turn telemetry start failed:', (err as Error).message);
      return null;
    });

    // history 已包含刚持久化的当前用户消息；压缩过程通过 onCompact 推送 SSE，完成后继续主循环
    const history = await loadAgentContext(sessionId, {
      upToMessageId: branchParentId,
      onCompact: (e) => {
        if (e.type === 'start') emit({ type: 'context_compact_start', messageCount: e.messageCount });
        else if (e.type === 'end') {
          if (!e.failed) compacted = true;
          emit({
            type: 'context_compact_end',
            messageCount: e.messageCount,
            summary: e.summary,
            ...(e.failed ? { failed: true } : {}),
          });
        }
      },
    });
    contextTokens = estimateContextTokens(history);
    // 记忆与面板上下文互不依赖，并行读取；个人上下文读取失败时为空串，不阻断对话
    const [memoryPrompt, personalPrompt] = await Promise.all([
      loadAgentMemoryPrompt(12, opts.userId),
      loadPersonalContextPrompt(),
    ]);
    const systemPrompt = buildAgentSystemPrompt(buildToolPrompt(toolScope), memoryPrompt, personalPrompt);

    while (llmCalls < maxLlmCalls) {
      llmCalls++;
      const messages = [
        { role: 'system', content: systemPrompt },
        ...history.map((m) => ({ role: m.role, content: m.content })),
        ...turnMessages,
      ];

      // 每步都流式：最终回答逐字推送；工具调用 JSON 在完整返回前不透出 delta
      const stepStream = { buffer: '' };
      const callStartedAt = Date.now();
      const llmResult = await chatCompletion({
        messages,
        maxTokens: 4096,
        stream: true,
        onDelta: (text: string) => streamDelta(stepStream, text),
      });
      await recordCall(llmResult, Date.now() - callStartedAt);
      const content = llmResult.content;

      const contentText = (content || '').trim();
      if (!contentText) {
        throw new Error('LLM 返回空内容，请重试');
      }

      // 一条回复可能含整批调用（JSON 数组或连续对象），必须全部执行；
      // 旧实现只取第一个，其余被模型反复重发，最终烧完工具步数触顶。
      const parsedCalls = tryParseToolCalls(contentText);
      // 原生 DSML 块等价于模型发起的工具调用：能解析就直接执行，保留其检索意图
      const nativeCalls = parsedCalls.length > 0 ? [] : parseToolMarkupCalls(contentText);
      if (parsedCalls.length === 0 && nativeCalls.length === 0) {
        // 工具调用形状但解析失败（截断/损坏的 JSON）→ 回喂模型重试，绝不让损坏的
        // JSON 落最终回答出口（否则用户直接看到原始截断文本，如 {"tool":...,"args":{"）
        if (looksLikeJson(contentText) && parseJsonLike(contentText) === null) {
          corrections++;
          if (corrections > MAX_CORRECTION_STEPS) break;
          const feedback = '【格式错误】你的输出是 JSON 形状但无法解析为合法工具调用（可能被截断）。请重新输出严格 JSON：{"tool":"<工具名>","args":{...}}；或改为输出纯文本最终回答。';
          turnMessages.push({ role: 'user', content: feedback });
          await appendAgentMessage(sessionId, 'system', feedback, undefined, branchParentId);
          resetAnswer();
          continue;
        }
        // 原生工具标记（如 <||DSML||calls>）无法解析成调用（截断/畸形）→ 回喂纠错。
        // 即使剥离后有正文也不放行：模型显然想调工具，残缺回答对用户没有价值。
        const stripped = stripToolProtocolFromAnswer(contentText);
        if (hasToolProtocolTokens(contentText)) {
          corrections++;
          if (corrections > MAX_CORRECTION_STEPS) {
            reply = '模型这次没有返回可展示的回答，请重试或换个问法。';
            const assistantMessageId = await appendAgentMessage(
              sessionId, 'assistant', reply, turnId ? { turnId } : undefined, branchParentId,
            );
            await touchAgentSession(sessionId);
            turnStatus = 'succeeded';
            stats.contextTokens = contextTokens;
            stats.compacted = compacted;
            emit({ type: 'done', sessionId, turnId, reply, steps: llmCalls, toolLog, truncated: false, userMessageId, assistantMessageId, stats });
            return { sessionId, turnId, reply, steps: llmCalls, toolLog, truncated: false, userMessageId, assistantMessageId, stats };
          }
          const feedback =
            '【格式错误】你把模型内部的工具调用标记当成正文输出了，用户看不到这类内容。需要调用工具时只输出严格 JSON：{"tool":"<工具名>","args":{...}}；不再调用工具时，请直接用中文 markdown 总结给用户。';
          turnMessages.push({ role: 'user', content: feedback });
          await appendAgentMessage(sessionId, 'system', feedback, undefined, branchParentId);
          resetAnswer();
          continue;
        }
        // 最终回答：剥离误附的工具协议 → 截断检测 → markdown 修复
        const formatted = formatFinalAnswer(stripped);
        // 有明确数据依据的建议/操作指令放行；无依据的仍先给一次改写机会。
        const violatesTradePolicy = findActionableTradeInstruction(formatted.text);
        if (violatesTradePolicy && corrections < MAX_CORRECTION_STEPS) {
          corrections++;
          turnMessages.push({ role: 'user', content: COMPLIANCE_FEEDBACK });
          await appendAgentMessage(sessionId, 'system', COMPLIANCE_FEEDBACK, undefined, branchParentId);
          resetAnswer();
          continue;
        }
        reply = violatesTradePolicy
          ? '模型回答包含缺少数据依据的交易建议或操作指令，已拦截。请补充具体数据依据与来源后重试，或继续询问行业趋势、政策影响或风险验证条件。'
          : formatted.text;
        const truncated = violatesTradePolicy ? false : formatted.truncated;
        const assistantMessageId = await appendAgentMessage(
          sessionId, 'assistant', reply, turnId ? { turnId } : undefined, branchParentId,
        );
        await touchAgentSession(sessionId);
        turnStatus = 'succeeded';
        stats.contextTokens = contextTokens;
        stats.compacted = compacted;
        emit({
          type: 'done',
          sessionId,
          turnId,
          reply,
          steps: llmCalls,
          toolLog,
          truncated,
          userMessageId,
          assistantMessageId,
          stats,
        });
        return { sessionId, turnId, reply, steps: llmCalls, toolLog, truncated, userMessageId, assistantMessageId, stats };
      }

      const callsToRun = parsedCalls.length > 0 ? parsedCalls : nativeCalls;
      let executedInStep = 0;
      let capReached = false;

      // 一批调用可能来自 JSON 数组、连续对象或原生 DSML 块；逐个执行再回喂
      for (const call of callsToRun) {
        const tool = getTool(call.tool, toolScope);
        if (!tool) {
          corrections++;
          if (corrections > MAX_CORRECTION_STEPS) break;
          const feedback = `【工具不存在】工具 "${call.tool}" 未注册。可用工具：${buildToolPrompt(toolScope).split('\n').map((l) => l.split(':')[0]).join(', ')}。请重试。`;
          turnMessages.push({ role: 'user', content: feedback });
          await appendAgentMessage(sessionId, 'system', feedback, undefined, branchParentId);
          resetAnswer();
          continue;
        }

        const argError = validateToolArgs(tool, call.args || {});
        if (argError) {
          corrections++;
          if (corrections > MAX_CORRECTION_STEPS) break;
          const feedback = `【参数错误】工具 "${tool.name}" 参数无效：${argError}。请按参数 schema 重新构造：{"tool":"${tool.name}","args":{...}}。`;
          turnMessages.push({ role: 'user', content: feedback });
          await appendAgentMessage(sessionId, 'system', feedback, undefined, branchParentId);
          resetAnswer();
          continue;
        }

        if (toolSteps >= maxToolSteps) {
          capReached = true;
          break;
        }

        emit({ type: 'tool_start', tool: tool.name, args: call.args || {} });

        let resultText: string;
        let ok = true;
        try {
          resultText = await tool.execute(call.args || {}, { sessionId, turnId, userId: opts.userId ?? null });
          if (resultText.length > TOOL_RESULT_MAX_CHARS) {
            resultText = resultText.slice(0, TOOL_RESULT_MAX_CHARS) + '\n…(结果过长已截断)';
          }
        } catch (err) {
          ok = false;
          const message = err instanceof Error ? err.message : String(err);
          // 摘要会展示在「来源与工具记录」，错误文本同样不能带接口地址与请求 ID。
          resultText = `工具执行失败: ${sanitizeErrorMessage(message)}`;
        }
        toolSteps++;
        const summary = sanitizeToolSummary(resultText.split('\n')[0]).slice(0, 100);
        toolLog.push({
          name: tool.name,
          args: call.args || {},
          ok,
          summary,
        });
        emit({ type: 'tool_end', tool: tool.name, ok, summary });

        // 批量调用逐条落库，不能让每条结果都挂着整批原文；
        // 原生调用统一转成 JSON 协议，避免下一轮上下文再喂回 DSML 标记
        const protocolText = parsedCalls.length === 1
          ? contentText
          : JSON.stringify({ tool: call.tool, args: call.args || {} });
        const meta = { toolCall: { name: tool.name, args: call.args || {}, status: ok ? 'done' : 'error' } };
        const toolCallMessageId = await appendAgentMessage(
          sessionId, 'assistant', protocolText, meta, branchParentId,
        );
        const toolResultMessageId = await appendAgentMessage(
          sessionId,
          'user',
          `【工具 ${tool.name} 结果】\n${resultText}`,
          { toolResult: { name: tool.name, ok, content: resultText.slice(0, 200) } },
          toolCallMessageId,
        );
        branchParentId = toolResultMessageId;

        turnMessages.push({ role: 'assistant', content: protocolText });
        turnMessages.push({ role: 'user', content: `【工具 ${tool.name} 结果】\n${resultText}` });
        executedInStep++;
      }

      if (capReached) break;
      if (executedInStep === 0) {
        if (corrections > MAX_CORRECTION_STEPS) break;
        continue;
      }
    }

    // 触顶：追加一次「仅总结、禁止再调工具」的 LLM 调用，避免只返回空提示
    const synthMessages = [
      { role: 'system', content: systemPrompt },
      ...history.map((m) => ({ role: m.role, content: m.content })),
      ...turnMessages,
      {
        role: 'user',
        content:
          '【系统】单轮工具调用已达上限。请基于以上工具结果直接给出最终回答（纯文本 markdown，禁止再输出工具 JSON）。' +
          '若给出买入/卖出/加仓/持有/目标价等建议或操作指令，必须写明基于以上工具结果的具体数据依据（指标、数值、来源与时间）及验证/失效条件与风险；缺少数据依据时只写研究层面的趋势、关注方向与验证条件。',
      },
    ];
    // 触顶总结与普通回答一样边生成边推送（先缓冲整段会让用户在工具跑完后干等）。
    // 合规仍是事后校验：违规文本可能已短暂透出，done.reply 会用改写/拦截文案覆盖；
    // 重试前发 answer_reset 清掉前端已渲染的旧文本。
    const announceSummary = () => emit({ type: 'delta', text: `${TRUNCATED_REPLY_PREFIX}\n\n` });
    const synthesize = async (messages: Array<{ role: string; content: string }>) => {
      llmCalls++;
      const stream = { buffer: '' };
      const startedAt = Date.now();
      const result = await chatCompletion({
        messages,
        maxTokens: 4096,
        stream: true,
        onDelta: (text: string) => streamDelta(stream, text),
      });
      await recordCall(result, Date.now() - startedAt);
      return stripToolProtocolFromAnswer((result.content || stream.buffer).trim());
    };

    resetAnswer();
    announceSummary();
    let synthFormatted = formatFinalAnswer(await synthesize(synthMessages));
    if (synthFormatted.text.trim() && findActionableTradeInstruction(synthFormatted.text)) {
      // 与普通最终回答一样给一次改写机会，而不是直接掉进固定拦截文案
      resetAnswer();
      announceSummary();
      const retryRaw = await synthesize([
        ...synthMessages,
        { role: 'assistant', content: synthFormatted.text },
        { role: 'user', content: COMPLIANCE_FEEDBACK },
      ]);
      synthFormatted = formatFinalAnswer(retryRaw);
    }
    const synthText = synthFormatted.text.trim();
    if (!synthText) {
      reply = `已达到单轮工具调用上限（${maxToolSteps} 次工具调用），暂未生成总结。请点击「继续分析」或追问。`;
    } else if (findActionableTradeInstruction(synthText)) {
      reply = `已达到单轮工具调用上限（${maxToolSteps} 次工具调用）。模型总结包含缺少数据依据的交易建议或操作指令，已拦截；请继续追问行业趋势或风险验证条件，或要求补充具体数据依据后重试。`;
    } else {
      reply = `${TRUNCATED_REPLY_PREFIX}\n\n${synthFormatted.text}`;
    }
    const assistantMessageId = await appendAgentMessage(
      sessionId, 'assistant', reply, turnId ? { turnId } : undefined, branchParentId,
    );
    await touchAgentSession(sessionId);
    turnStatus = 'succeeded';
    stats.contextTokens = contextTokens;
    stats.compacted = compacted;
    emit({ type: 'done', sessionId, turnId, reply, steps: llmCalls, toolLog, truncated: true, userMessageId, assistantMessageId, stats });
    return { sessionId, turnId, reply, steps: llmCalls, toolLog, truncated: true, userMessageId, assistantMessageId, stats };
    } catch (err) {
      turnStatus = 'failed';
      turnError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      await finishTurn();
      release();
    }
  } catch (err) {
    // 错误时携带已创建的 sessionId：客户端失败重试可续用同一会话，避免孤儿会话
    if (sessionId != null) (err as Error & { sessionId?: number }).sessionId = sessionId;
    throw err;
  }
}
