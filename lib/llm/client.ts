/**
 * Generic OpenAI-compatible Chat Completions Client.
 *
 * Works with DeepSeek, OpenAI, Groq, Together, vLLM/Ollama, and any
 * provider that exposes an OpenAI-compatible /v1/chat/completions endpoint.
 */

import { LLM_CONFIG, getChatCompletionsUrl, getEffectiveLlmConfig, PRICING } from './config';

export const usageLog = [];

/** usageLog 保留上限:桌面端长驻进程会无限累计,数组必须封顶防内存增长。 */
const USAGE_LOG_MAX = 1000;

function pushUsage(entry) {
  usageLog.push(entry);
  if (usageLog.length > USAGE_LOG_MAX) usageLog.splice(0, usageLog.length - USAGE_LOG_MAX);
}

/** 超时/断网与服务端拒绝是传输层问题，用 code 与内容校验失败区分开，调用方才能如实记账。 */
export class LlmRequestError extends Error {
  code: 'LLM_TIMEOUT' | 'LLM_UNAVAILABLE';

  constructor(message, code) {
    super(message);
    this.name = 'LlmRequestError';
    this.code = code;
  }
}

/**
 * OpenAI-compatible chat completion.
 *
 * @param stream  为 true 时使用 SSE 流式响应，逐段回调 onDelta(text)
 * @param onDelta 流式时每个内容片段回调（用于前端打字机式展示）
 * @param timeoutMs 单次调用超时；长输出调用可覆盖默认值
 */
export async function chatCompletion({ systemPrompt = undefined, userMessage = undefined, messages = undefined, extra = undefined, temperature = undefined, maxTokens = undefined, stream = false, onDelta = undefined, timeoutMs = LLM_CONFIG.timeoutMs }) {
  // 运行时设置（设置弹窗）优先于环境变量：model/baseUrl/apiKey 每次调用读取（30s 缓存）
  const cfg = await getEffectiveLlmConfig();
  const url = (cfg.baseUrl || LLM_CONFIG.baseUrl).replace(/\/+$/, '');
  const completionsUrl =
    url.endsWith('/chat/completions')
      ? url
      : url.endsWith('/v1')
        ? `${url}/chat/completions`
        : `${url}/v1/chat/completions`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const body = {
      model: cfg.model,
      // messages 优先（多轮/工具调用场景），否则降级为 system+user 单轮
      messages: messages ?? [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
      temperature: temperature ?? LLM_CONFIG.temperature,
      max_tokens: maxTokens ?? LLM_CONFIG.maxTokens,
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...extra,
    };

    const res = await fetch(completionsUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new LlmRequestError(`LLM API ${res.status}: ${text.slice(0, 300)}`, 'LLM_UNAVAILABLE');
    }

    if (!stream) {
      const json = await res.json();
      const entry = {
        timestamp: new Date().toISOString(),
        model: cfg.model,
        usage: json.usage,
      };
      pushUsage(entry);
      const content = json.choices?.[0]?.message?.content || '';
      // finishReason='length' 表示达到 max_tokens 被截断，调用方据此区分「答错」与「没答完」
      const finishReason = json.choices?.[0]?.finish_reason ?? null;
      return { content, usage: json.usage, model: cfg.model, finishReason };
    }

    // ── SSE 流式解析 ──
    const reader = res.body?.getReader();
    if (!reader) throw new Error('LLM stream not supported');

    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let usage;
    let finishReason = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          const json = JSON.parse(data);
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) {
            content += delta;
            onDelta?.(delta);
          }
          if (json.usage) usage = json.usage;
          if (json.choices?.[0]?.finish_reason) finishReason = json.choices[0].finish_reason;
        } catch {
          // 忽略不完整/非 JSON 数据行
        }
      }
    }

    pushUsage({
      timestamp: new Date().toISOString(),
      model: cfg.model,
      usage,
    });
    return { content, usage, model: cfg.model, finishReason };
  } catch (err) {
    if (err instanceof LlmRequestError) throw err;
    if (err && err.name === 'AbortError') {
      throw new LlmRequestError(
        `模型请求超时（${Math.round(timeoutMs / 1000)} 秒）`,
        'LLM_TIMEOUT',
      );
    }
    // undici 的断网/解析失败都是 TypeError('fetch failed')，真正原因在 cause 里
    if (err instanceof TypeError) {
      const cause = err.cause instanceof Error && err.cause.message ? `（${err.cause.message}）` : '';
      throw new LlmRequestError(`模型服务连接失败${cause}`, 'LLM_UNAVAILABLE');
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

export function getUsageStats() {
  return usageLog.reduce(
    (acc, e) => ({
      prompt_tokens: acc.prompt_tokens + (e.usage?.prompt_tokens || 0),
      completion_tokens: acc.completion_tokens + (e.usage?.completion_tokens || 0),
      total_tokens: acc.total_tokens + (e.usage?.total_tokens || 0),
      calls: acc.calls + 1,
      errors: acc.errors + (e.error ? 1 : 0),
    }),
    { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, calls: 0, errors: 0 }
  );
}

export function getCostEstimate() {
  const stats = getUsageStats();
  const inputCost = (stats.prompt_tokens / 1_000_000) * PRICING.inputPerMillion;
  const outputCost = (stats.completion_tokens / 1_000_000) * PRICING.outputPerMillion;
  const total = Math.round((inputCost + outputCost) * 1000) / 1000;
  return {
    ...stats,
    estimated_cost: total,
    estimated_cost_rmb: total, // backward compat
    input_cost: Math.round(inputCost * 1000) / 1000,
    output_cost: Math.round(outputCost * 1000) / 1000,
    currency: PRICING.currency,
  };
}
