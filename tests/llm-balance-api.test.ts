import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/auth', () => ({
  getSessionUser: vi.fn(async () => 'zephyr'),
  SESSION_COOKIE: 'fs_session',
}));

vi.mock('../lib/llm/balance', () => ({
  getLlmBalance: vi.fn(async () => ({
    configured: true,
    supported: true,
    provider: 'deepseek',
    providerLabel: 'DeepSeek',
    baseUrlHost: 'api.deepseek.com',
    isAvailable: true,
    balances: [{ currency: 'CNY', total: '24.06' }],
    fetchedAt: '2026-12-07T00:00:00.000Z',
  })),
}));

import { getSessionUser } from '../lib/auth';
import handler from '../pages/api/settings/llm-balance';

function fakeRes() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
    setHeader(key: string, value: string) { this.headers[key] = value; },
  };
  return res;
}

describe('GET /api/settings/llm-balance', () => {
  afterEach(() => {
    vi.mocked(getSessionUser).mockResolvedValue('zephyr');
  });

  it('returns the balance for a signed-in user', async () => {
    const res = fakeRes();
    await handler({ method: 'GET', cookies: { fs_session: 'token' }, headers: {} }, res);

    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toMatchObject({ provider: 'deepseek', balances: [{ currency: 'CNY', total: '24.06' }] });
  });

  it('rejects anonymous requests', async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce(null);
    const res = fakeRes();
    await handler({ method: 'GET', cookies: {}, headers: {} }, res);

    expect(res.statusCode).toBe(401);
  });

  it('only allows GET', async () => {
    const res = fakeRes();
    await handler({ method: 'POST', cookies: { fs_session: 'token' }, headers: {} }, res);

    expect(res.statusCode).toBe(405);
  });
});
