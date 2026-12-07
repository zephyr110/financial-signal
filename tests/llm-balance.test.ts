import { afterEach, describe, expect, it, vi } from 'vitest';

// balance 经 config 读运行时设置（DB）；这些用例只测传输层，置空回退即可。
vi.mock('../lib/settings', () => ({
  SETTING_KEYS: { LLM_MODEL: 'llm_model', LLM_BASE_URL: 'llm_base_url', LLM_API_KEY: 'llm_api_key' },
  getSetting: vi.fn(async () => null),
}));

import { queryProviderBalance } from '../lib/llm/balance';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const deepseekBase = 'https://api.deepseek.com/v1';
const moonshotCnBase = 'https://api.moonshot.cn/v1';

describe('queryProviderBalance', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes the DeepSeek balance response', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      is_available: true,
      balance_infos: [{
        currency: 'CNY',
        total_balance: '24.06',
        granted_balance: '0.00',
        topped_up_balance: '24.06',
      }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await queryProviderBalance({ apiKey: 'sk-test', baseUrl: deepseekBase });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.deepseek.com/user/balance',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer sk-test' }),
      }),
    );
    expect(result).toMatchObject({
      configured: true,
      supported: true,
      provider: 'deepseek',
      providerLabel: 'DeepSeek',
      isAvailable: true,
      balances: [{ currency: 'CNY', total: '24.06', granted: '0.00', toppedUp: '24.06' }],
    });
    expect(result.message).toBeUndefined();
    expect(result.fetchedAt).toBeTruthy();
  });

  it('accepts a zero-balance DeepSeek payload with empty details', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ is_available: false, balance_infos: [] })));

    const result = await queryProviderBalance({ apiKey: 'sk-test', baseUrl: deepseekBase });

    expect(result).toMatchObject({ supported: true, isAvailable: false, balances: [] });
    expect(result.message).toBeUndefined();
  });

  it('normalizes the Moonshot CNY balance response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      code: 0,
      data: { available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 },
      status: true,
    })));

    const result = await queryProviderBalance({ apiKey: 'sk-moon', baseUrl: moonshotCnBase });

    expect(result).toMatchObject({
      supported: true,
      provider: 'moonshot',
      balances: [{ currency: 'CNY', total: '49.59', granted: '46.59', toppedUp: '3.00' }],
    });
  });

  it('labels the Moonshot international endpoint as USD', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      code: 0,
      data: { available_balance: 10, voucher_balance: 0, cash_balance: 10 },
      status: true,
    })));

    const result = await queryProviderBalance({ apiKey: 'sk-moon', baseUrl: 'https://api.moonshot.ai/v1' });

    expect(result.balances[0]).toMatchObject({ currency: 'USD', total: '10.00' });
  });

  it('rejects a Moonshot payload with status:false even on HTTP 200', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      code: 401,
      data: null,
      status: false,
    })));

    const result = await queryProviderBalance({ apiKey: 'sk-moon', baseUrl: moonshotCnBase });

    expect(result.balances).toEqual([]);
    expect(result.message).toBe('服务商返回了无法识别的余额数据。');
  });

  it('reports unsupported providers instead of guessing an endpoint', async () => {
    const result = await queryProviderBalance({ apiKey: 'sk-openai', baseUrl: 'https://api.openai.com/v1' });

    expect(result).toMatchObject({ supported: false, provider: null, baseUrlHost: 'api.openai.com' });
    expect(result.message).toContain('未提供余额查询接口');
  });

  it('asks for a key when none is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await queryProviderBalance({ apiKey: '', baseUrl: deepseekBase });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ configured: false, supported: true, provider: 'deepseek' });
    expect(result.message).toContain('尚未配置 API Key');
  });

  it('maps invalid credentials to a clear message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'unauthorized' }, 401)));

    const result = await queryProviderBalance({ apiKey: 'sk-bad', baseUrl: deepseekBase });

    expect(result.message).toBe('API Key 无效或无权限查询余额。');
  });

  it('maps non-auth HTTP failures to a status message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'boom' }, 502)));

    const result = await queryProviderBalance({ apiKey: 'sk-test', baseUrl: deepseekBase });

    expect(result.message).toBe('服务商返回 HTTP 502，暂时无法查询余额。');
  });

  it('maps aborts to a timeout message', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('This operation was aborted', 'AbortError'));
        });
      })));

      const pending = queryProviderBalance({ apiKey: 'sk-test', baseUrl: deepseekBase });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;

      expect(result.message).toBe('查询余额超时，请稍后重试。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps network failures to a connection message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));

    const result = await queryProviderBalance({ apiKey: 'sk-test', baseUrl: deepseekBase });

    expect(result.message).toBe('无法连接服务商，请检查网络后重试。');
  });

  it('maps unparseable bodies to an unrecognized payload message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>error</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    })));

    const result = await queryProviderBalance({ apiKey: 'sk-test', baseUrl: deepseekBase });

    expect(result.message).toBe('服务商返回了无法识别的余额数据。');
  });
});
