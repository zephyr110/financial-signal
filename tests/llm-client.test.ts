import { afterEach, describe, expect, it, vi } from 'vitest'

// client 会读运行时设置（DB）；这里只测传输层，置空回退到环境变量即可。
vi.mock('../lib/settings', () => ({
  SETTING_KEYS: { LLM_MODEL: 'llm_model', LLM_BASE_URL: 'llm_base_url', LLM_API_KEY: 'llm_api_key' },
  getSetting: vi.fn(async () => null),
}))

import { chatCompletion } from '../lib/llm/client'

/** 传输层失败必须带 code：计划任务据此区分「模型没答」与「模型答错」，不能一律记成输出问题。 */
describe('chatCompletion transport failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('per-call timeout aborts the request and reports LLM_TIMEOUT', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('This operation was aborted', 'AbortError'))
      })
    })))

    await expect(chatCompletion({ systemPrompt: 's', userMessage: 'u', timeoutMs: 30 }))
      .rejects.toMatchObject({ code: 'LLM_TIMEOUT' })
  })

  it('network failure reports LLM_UNAVAILABLE with the cause', async () => {
    const err = new TypeError('fetch failed')
    ;(err as TypeError & { cause?: unknown }).cause = new Error('getaddrinfo ENOTFOUND api.example.com')
    vi.stubGlobal('fetch', vi.fn(async () => { throw err }))

    await expect(chatCompletion({ systemPrompt: 's', userMessage: 'u' }))
      .rejects.toMatchObject({
        code: 'LLM_UNAVAILABLE',
        message: '模型服务连接失败（getaddrinfo ENOTFOUND api.example.com）',
      })
  })

  it('provider HTTP errors report LLM_UNAVAILABLE', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Insufficient Balance', { status: 402 })))

    await expect(chatCompletion({ systemPrompt: 's', userMessage: 'u' }))
      .rejects.toMatchObject({ code: 'LLM_UNAVAILABLE', message: 'LLM API 402: Insufficient Balance' })
  })
})

/** 推理模型的 reasoning 也计入 max_tokens；截断要靠 finish_reason 识别，而非误判成 JSON 写错。 */
describe('chatCompletion finishReason', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('surfaces finish_reason=length on the non-stream path', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"marketView":' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 4000, total_tokens: 4010 },
    }), { status: 200 })))

    const result = await chatCompletion({ systemPrompt: 's', userMessage: 'u' })
    expect(result.finishReason).toBe('length')
    expect(result.content).toBe('{"marketView":')
  })

  it('defaults finishReason to null when the provider omits it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{}' } }],
    }), { status: 200 })))

    const result = await chatCompletion({ systemPrompt: 's', userMessage: 'u' })
    expect(result.finishReason).toBeNull()
  })
})
