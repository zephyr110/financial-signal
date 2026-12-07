import { getEffectiveLlmConfig } from './config';

/**
 * 服务商账户余额查询：只登记确有公开余额接口的服务商；
 * 未知服务商（OpenAI、自建代理等）如实返回「不支持」，不猜测接口路径。
 */

export interface BalanceEntry {
  currency: string;
  total: string;
  granted?: string;
  toppedUp?: string;
}

export interface LlmBalanceResult {
  configured: boolean;
  supported: boolean;
  provider: string | null;
  providerLabel: string | null;
  baseUrlHost: string | null;
  isAvailable?: boolean;
  balances: BalanceEntry[];
  fetchedAt?: string;
  /** 未配置 / 不支持 / 查询失败时给用户看的一句话 */
  message?: string;
}

interface ProviderAdapter {
  id: string;
  label: string;
  hosts: string[];
  endpoint: (origin: string) => string;
  parse: (raw: unknown, host: string) => { isAvailable?: boolean; balances: BalanceEntry[] };
}

class BalancePayloadError extends Error {}
class BalanceHttpError extends Error {
  status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

const BALANCE_TIMEOUT_MS = 10_000;

const PROVIDERS: ProviderAdapter[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    hosts: ['api.deepseek.com'],
    endpoint: (origin) => `${origin}/user/balance`,
    parse: (raw) => {
      const obj = asRecord(raw);
      if (!obj) throw new BalancePayloadError('payload');
      const infos = Array.isArray(obj.balance_infos) ? obj.balance_infos : [];
      const isAvailable = typeof obj.is_available === 'boolean' ? obj.is_available : undefined;
      // 真余额为 0 时允许空明细，但两个字段都没有的响应视为无法识别
      if (infos.length === 0 && isAvailable === undefined) throw new BalancePayloadError('payload');
      return {
        isAvailable,
        balances: infos.map((item) => {
          const info = asRecord(item);
          if (!info) throw new BalancePayloadError('payload');
          return {
            currency: typeof info.currency === 'string' && info.currency.trim() ? info.currency.trim() : 'CNY',
            total: money(info.total_balance),
            granted: optionalMoney(info.granted_balance),
            toppedUp: optionalMoney(info.topped_up_balance),
          };
        }),
      };
    },
  },
  {
    id: 'moonshot',
    label: 'Moonshot（Kimi）',
    hosts: ['api.moonshot.cn', 'api.moonshot.ai'],
    endpoint: (origin) => `${origin}/v1/users/me/balance`,
    parse: (raw, host) => {
      const obj = asRecord(raw);
      // 该接口 HTTP 200 也可能带 status:false / 非零 code，必须同时检查
      if (!obj || obj.code !== 0 || obj.status === false) throw new BalancePayloadError('payload');
      const data = asRecord(obj.data);
      if (!data) throw new BalancePayloadError('payload');
      return {
        balances: [{
          currency: host.endsWith('.cn') ? 'CNY' : 'USD',
          total: money(data.available_balance),
          granted: optionalMoney(data.voucher_balance),
          toppedUp: optionalMoney(data.cash_balance),
        }],
      };
    },
  },
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function money(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return value.toFixed(2);
  if (typeof value === 'string' && value.trim()) return value.trim();
  throw new BalancePayloadError('payload');
}

function optionalMoney(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value.toFixed(2);
  if (typeof value === 'string' && value.trim()) return value.trim();
  return undefined;
}

async function fetchJson(url: string, apiKey: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BALANCE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) throw new BalanceHttpError(res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function describeBalanceError(error: unknown): string {
  if (error instanceof BalanceHttpError) {
    if (error.status === 401 || error.status === 403) return 'API Key 无效或无权限查询余额。';
    return `服务商返回 HTTP ${error.status}，暂时无法查询余额。`;
  }
  if (error instanceof BalancePayloadError || error instanceof SyntaxError) {
    return '服务商返回了无法识别的余额数据。';
  }
  // DOMException 在部分运行时不是 Error 子类，按 name 判断中止
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  if (name === 'AbortError') return '查询余额超时，请稍后重试。';
  return '无法连接服务商，请检查网络后重试。';
}

export async function queryProviderBalance(input: {
  apiKey?: string | null;
  baseUrl?: string | null;
}): Promise<LlmBalanceResult> {
  const rawBaseUrl = String(input.baseUrl ?? '').trim();
  const host = (() => {
    try { return new URL(rawBaseUrl).hostname.toLowerCase(); } catch { return null; }
  })();
  const adapter = host ? PROVIDERS.find((p) => p.hosts.includes(host)) : undefined;

  if (!adapter) {
    return {
      configured: Boolean(input.apiKey),
      supported: false,
      provider: null,
      providerLabel: null,
      baseUrlHost: host,
      balances: [],
      message: `当前服务商（${host || '未识别的接口地址'}）未提供余额查询接口，请前往服务商控制台查看余额。`,
    };
  }
  if (!input.apiKey) {
    return {
      configured: false,
      supported: true,
      provider: adapter.id,
      providerLabel: adapter.label,
      baseUrlHost: host,
      balances: [],
      message: '尚未配置 API Key，保存后即可查询余额。',
    };
  }

  const origin = new URL(rawBaseUrl).origin;
  try {
    const parsed = adapter.parse(await fetchJson(adapter.endpoint(origin), input.apiKey), host as string);
    return {
      configured: true,
      supported: true,
      provider: adapter.id,
      providerLabel: adapter.label,
      baseUrlHost: host,
      isAvailable: parsed.isAvailable,
      balances: parsed.balances,
      fetchedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      configured: true,
      supported: true,
      provider: adapter.id,
      providerLabel: adapter.label,
      baseUrlHost: host,
      balances: [],
      message: describeBalanceError(error),
    };
  }
}

/** 按当前生效的模型配置（设置弹窗 > 环境变量）查询余额。 */
export async function getLlmBalance(): Promise<LlmBalanceResult> {
  const cfg = await getEffectiveLlmConfig();
  return queryProviderBalance({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
}
