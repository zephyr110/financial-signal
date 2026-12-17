import fs from 'node:fs';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// 真实临时库验证 withPipelineRun 落的 pipeline_run 状态；chatCompletion 全 mock。
const dbPath = vi.hoisted(() => {
  const p = `${process.env.TMPDIR || '/tmp'}/test-event-threads-${process.pid}-${Date.now()}.db`;
  process.env.NEWS_DB_PATH = p;
  process.env.LLM_API_KEY = 'test-key';
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  return p;
});

const { chatCompletion } = vi.hoisted(() => ({ chatCompletion: vi.fn() }));
vi.mock('../lib/llm/client', () => ({ chatCompletion }));
vi.mock('../lib/cronAuth', () => ({ assertCronAuth: vi.fn(async () => true) }));

import { getDb, insertNewsBatch, insertAnalysis } from '../lib/db';
import { detectEventThreads } from '../lib/analyze';
import {
  withPipelineRun,
  isJobFresh,
  isJobBackingOff,
  getLatestJobRun,
  isRecordedPipelineFailure,
  PIPELINE_FAILURE_BACKOFF_MS,
} from '../lib/pipeline';
import eventThreadsHandler from '../pages/api/cron/event-threads';

const SIX_HOURS = 6 * 3600 * 1000;

beforeAll(async () => {
  const db = await getDb();
  const now = new Date().toISOString();
  const items = Array.from({ length: 5 }, (_, i) => ({
    source: 'sina',
    source_id: `et-seed-${i}`,
    title: `事件线索测试新闻 ${i}`,
    content: `事件线索测试内容 ${i}`,
    published_at: now,
    docurl: null,
  }));
  await insertNewsBatch(items);
  for (let i = 0; i < 5; i++) {
    const row = await db.execute({
      sql: 'SELECT id FROM news_archive WHERE source_id = ?',
      args: [`et-seed-${i}`],
    });
    await insertAnalysis({
      news_id: Number(row.rows[0].id),
      signal_score: 4,
      category: 'policy',
      impact_level: 'significant',
      industries: ['银行'],
      companies: null,
      sentiment: 'positive',
      summary: `事件线索测试摘要 ${i}`,
      deep_analysis: null,
      tags: null,
    });
  }
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  chatCompletion.mockReset();
  const db = await getDb();
  await db.execute({ sql: 'DELETE FROM pipeline_run' });
  await db.execute({ sql: 'DELETE FROM event_threads' });
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  // 先关 libsql 单例：WAL 模式下不关库直接删主文件会遗留 -wal/-shm 孤儿文件。
  const db = await getDb();
  await db.close();
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
});

async function insertRun(
  status: 'success' | 'failed' | 'running',
  startedAt: string,
  finishedAt: string | null = startedAt,
  error: string | null = null,
) {
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO pipeline_run (job_name, batch_id, retry_count, status, started_at, finished_at, error)
          VALUES ('event-threads', 'seed', 0, ?, ?, ?, ?)`,
    args: [status, startedAt, finishedAt, error],
  });
}

function mockReq(query: Record<string, string> = {}) {
  return { method: 'GET', query, headers: {} } as any;
}

function mockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    setHeader() {
      return this;
    },
  };
  return res;
}

describe('detectEventThreads 失败必须抛出并记入 pipeline_run', () => {
  it('模型调用失败：拒绝、记 failed、不锁 6h 新鲜度、退避窗口内阻止重试', async () => {
    chatCompletion.mockRejectedValueOnce(
      Object.assign(new Error('模型服务连接失败（timeout）'), { code: 'LLM_UNAVAILABLE' }),
    );

    let caught: unknown;
    try {
      await withPipelineRun('event-threads', 'b1', () => detectEventThreads(24), (r) => r.threads?.length || 0);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('模型服务连接失败');
    expect(isRecordedPipelineFailure(caught)).toBe(true);
    expect(isRecordedPipelineFailure(new Error('db down'))).toBe(false);

    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(false);
    expect(await isJobBackingOff('event-threads', PIPELINE_FAILURE_BACKOFF_MS)).toBe(true);
    const latest = await getLatestJobRun('event-threads');
    expect(latest?.status).toBe('failed');
    expect(latest?.error).toContain('模型服务连接失败');

    const failedAt = Date.now();
    // 退避窗口内仍挡住
    vi.setSystemTime(failedAt + PIPELINE_FAILURE_BACKOFF_MS - 1000);
    expect(await isJobBackingOff('event-threads', PIPELINE_FAILURE_BACKOFF_MS)).toBe(true);
    // 窗口一过就放行
    vi.setSystemTime(failedAt + PIPELINE_FAILURE_BACKOFF_MS + 1000);
    expect(await isJobBackingOff('event-threads', PIPELINE_FAILURE_BACKOFF_MS)).toBe(false);
    // 30 分钟调度 tick 略早于整点也必须已过退避（退避不能等于调度周期）
    vi.setSystemTime(failedAt + 30 * 60 * 1000 - 5000);
    expect(await isJobBackingOff('event-threads', PIPELINE_FAILURE_BACKOFF_MS)).toBe(false);
    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(false);
  });

  it('模型输出无法解析为 JSON 时抛错并记 failed', async () => {
    chatCompletion.mockResolvedValueOnce({ content: '{{{', usage: {} });

    await expect(
      withPipelineRun('event-threads', 'b2', () => detectEventThreads(24), (r) => r.threads?.length || 0),
    ).rejects.toThrow(/无法解析为事件线索 JSON/);

    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(false);
    const latest = await getLatestJobRun('event-threads');
    expect(latest?.status).toBe('failed');
    expect(latest?.error).toMatch(/无法解析为事件线索 JSON/);
  });

  it('输出缺少 event_threads 数组时抛错（不能静默返回 0 条）', async () => {
    chatCompletion.mockResolvedValueOnce({ content: '{"foo": []}', usage: {} });

    await expect(detectEventThreads(24)).rejects.toThrow('模型输出缺少 event_threads 数组');

    chatCompletion.mockResolvedValueOnce({ content: '{"event_threads": "oops"}', usage: {} });
    await expect(detectEventThreads(24)).rejects.toThrow('模型输出缺少 event_threads 数组');
  });

  it('截断输出被 jsonrepair 补成空数组也必须抛错，不锁 6h', async () => {
    chatCompletion.mockResolvedValueOnce({ content: '{"event_threads": [', usage: {} });

    await expect(
      withPipelineRun('event-threads', 'b-trunc-empty', () => detectEventThreads(24), (r) => r.threads?.length || 0),
    ).rejects.toThrow(/被截断/);

    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(false);
    const latest = await getLatestJobRun('event-threads');
    expect(latest?.status).toBe('failed');
    expect(latest?.error).toMatch(/被截断/);
    const db = await getDb();
    const rows = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM event_threads', args: [] });
    expect(Number(rows.rows[0].n)).toBe(0);
  });

  it('截断在线程中途时不落库残缺线索', async () => {
    chatCompletion.mockResolvedValueOnce({
      content: '{"event_threads": [{"title": "x"',
      usage: {},
    });

    await expect(detectEventThreads(24)).rejects.toThrow(/被截断/);

    const db = await getDb();
    const rows = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM event_threads', args: [] });
    expect(Number(rows.rows[0].n)).toBe(0);
  });
});

describe('detectEventThreads 成功路径', () => {
  it('合法空数组记 success 0 条，并进入 6h 新鲜度窗口', async () => {
    chatCompletion.mockResolvedValueOnce({ content: '{"event_threads": []}', usage: {} });

    const result = await withPipelineRun(
      'event-threads',
      'b3',
      () => detectEventThreads(24),
      (r) => r.threads?.length || 0,
    );

    expect(result.threads).toEqual([]);
    expect(result.highSignalCount).toBeGreaterThanOrEqual(5);
    const doneAt = Date.now();
    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(true);
    expect(await isJobBackingOff('event-threads', PIPELINE_FAILURE_BACKOFF_MS)).toBe(false);
    vi.setSystemTime(doneAt + SIX_HOURS - 1000);
    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(true);
    vi.setSystemTime(doneAt + SIX_HOURS + 1000);
    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(false);
    const latest = await getLatestJobRun('event-threads');
    expect(latest?.status).toBe('success');
    expect(latest?.error).toBeNull();
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});

describe('cron 端点复用同一闸门', () => {
  it('6h 内成功跳过，失败退避 15 分钟后在下一个调度 tick 真正重试', async () => {
    const base = Date.now();
    const minuteAgo = new Date(base - 60_000).toISOString();

    await insertRun('success', minuteAgo);
    let res = mockRes();
    await eventThreadsHandler(mockReq(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, skipped: 'fresh (within 6h)' });
    expect(chatCompletion).not.toHaveBeenCalled();

    const db = await getDb();
    await db.execute({ sql: 'DELETE FROM pipeline_run' });
    await insertRun('failed', minuteAgo, minuteAgo, 'upstream down');
    res = mockRes();
    await eventThreadsHandler(mockReq(), res);
    expect(res.body).toMatchObject({ ok: true, skipped: 'backoff' });
    expect(chatCompletion).not.toHaveBeenCalled();

    // 30 分钟调度 tick 略早于整点：退避必须已过期并真正调用模型
    vi.setSystemTime(base + 30 * 60 * 1000 - 5000);
    chatCompletion.mockResolvedValueOnce({ content: '{"event_threads": []}', usage: {} });
    res = mockRes();
    await eventThreadsHandler(mockReq({ batch: 'retry' }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, threads: [] });
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(true);
  });
});
