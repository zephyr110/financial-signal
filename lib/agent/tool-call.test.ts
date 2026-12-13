import { describe, it, expect } from 'vitest';
import { tryParseToolCall, tryParseToolCalls } from './tool-call';

describe('tryParseToolCalls', () => {
  it('解析连续的多个 JSON 工具调用', () => {
    const text =
      '{"tool":"search_news","args":{"query":"铜"}}' +
      '{"tool":"search_news","args":{"query":"AI 算力"}}';
    expect(tryParseToolCalls(text)).toEqual([
      { tool: 'search_news', args: { query: '铜' } },
      { tool: 'search_news', args: { query: 'AI 算力' } },
    ]);
  });

  it('解析 JSON 数组形式的批量调用', () => {
    const text = '[{"tool":"search_news","args":{"query":"铜"}},{"tool":"get_watchlist","args":{}}]';
    expect(tryParseToolCalls(text)).toEqual([
      { tool: 'search_news', args: { query: '铜' } },
      { tool: 'get_watchlist', args: {} },
    ]);
  });

  it('说明文字后的围栏批量调用也能整批解析', () => {
    const text = [
      '我同时查两个方向：',
      '```json',
      '{"tool":"search_news","args":{"query":"铜"}}',
      '{"tool":"search_news","args":{"query":"电网"}}',
      '```',
    ].join('\n');
    expect(tryParseToolCalls(text).map((call) => call.tool)).toEqual(['search_news', 'search_news']);
  });

  it('单个调用保持原有解析能力（末尾独立 JSON 行）', () => {
    const text = '换个方式查。\n{"tool":"search_news","args":{"query":"存储"}}';
    expect(tryParseToolCalls(text)).toEqual([
      { tool: 'search_news', args: { query: '存储' } },
    ]);
  });

  it('数组里混入非工具对象时整批拒绝，避免部分执行', () => {
    const text = '[{"tool":"search_news","args":{"query":"铜"}},{"foo":1}]';
    expect(tryParseToolCalls(text)).toEqual([]);
  });

  it('第二个调用被截断时整批拒绝（不能只执行第一个）', () => {
    const text = '{"tool":"search_news","args":{"query":"铜"}}{"tool":"search_news","args":{"';
    expect(tryParseToolCalls(text)).toEqual([]);
  });

  it('纯 JSON 但没有 tool 字段返回空', () => {
    expect(tryParseToolCalls('{"foo":"bar"}')).toEqual([]);
  });

  it('散文回答不被当成工具调用', () => {
    expect(tryParseToolCalls('铜矿板块目前处于供需缺口验证阶段。')).toEqual([]);
  });
});

describe('tryParseToolCall', () => {
  it('单数版本仍只返回第一个调用', () => {
    const text =
      '{"tool":"search_news","args":{"query":"铜"}}' +
      '{"tool":"search_news","args":{"query":"AI 算力"}}';
    expect(tryParseToolCall(text)?.args).toEqual({ query: '铜' });
  });
});
