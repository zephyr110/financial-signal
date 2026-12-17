import fs from 'node:fs';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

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

import { getDb, insertNewsBatch, insertAnalysis } from '../lib/db';
import { detectEventThreads } from '../lib/analyze';
import {
  withPipelineRun,
  isJobFresh,
  isJobBackingOff,
  getLatestJobRun,
  PIPELINE_FAILURE_BACKOFF_MS,
} from '../lib/pipeline';

const SIX_HOURS = 6 * 3600 * 1000;
const iso = (offsetH = 0) => new Date(Date.now() - offsetH * 3600 * 1000).toISOString();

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
  chatCompletion.mockReset();
  const db = await getDb();
  await db.execute({ sql: 'DELETE FROM pipeline_run' });
  await db.execute({ sql: 'DELETE FROM event_threads' });
});

afterAll(() => {
  fs.rmSync(dbPath, { force: true });
});

describe('detectEventThreads 失败必须抛出并记入 pipeline_run', () => {
  it('模型调用失败：拒绝、记 failed、不锁 6h 新鲜度、退避窗口内阻止重试', async () => {
    chatCompletion.mockRejectedValueOnce(
      Object.assign(new Error('模型服务连接失败（timeout）'), { code: 'LLM_UNAVAILABLE' }),
    );

    await expect(
      withPipelineRun('event-threads', 'b1', () => detectEventThreads(24), (r) => r.threads?.length || 0),
    ).rejects.toThrow('模型服务连接失败');

    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(false);
    expect(await isJobBackingOff('event-threads', PIPELINE_FAILURE_BACKOFF_MS)).toBe(true);
    const latest = await getLatestJobRun('event-threads');
    expect(latest?.status).toBe('failed');
    expect(latest?.error).toContain('模型服务连接失败');

    // 超过退避窗后允许再试，但仍不算新鲜成功
    const db = await getDb();
    await db.execute({
      sql: 'UPDATE pipeline_run SET started_at = ? WHERE job_name = ?',
      args: [iso(1), 'event-threads'],
    });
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
    expect(await isJobFresh('event-threads', SIX_HOURS)).toBe(true);
    expect(await isJobBackingOff('event-threads', PIPELINE_FAILURE_BACKOFF_MS)).toBe(false);
    const latest = await getLatestJobRun('event-threads');
    expect(latest?.status).toBe('success');
    expect(latest?.error).toBeNull();
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});
