import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mock 依赖：db 写入 + LLM 调用 ──

const db = vi.hoisted(() => ({
  appendAgentMessage: vi.fn().mockResolvedValue(undefined),
  createAgentSession: vi.fn().mockResolvedValue(1),
  touchAgentSession: vi.fn().mockResolvedValue(undefined),
  logEvent: vi.fn().mockResolvedValue(undefined),
  getAgentMessages: vi.fn().mockResolvedValue([]),
  // 工具依赖的只读查询也 mock 掉：测试不依赖真实 DB 状态（sweep#1）
  getBacktestByIndustry: vi.fn().mockResolvedValue([]),
  getEventThreadById: vi.fn().mockResolvedValue(null),
  startAgentTurn: vi.fn().mockResolvedValue('turn-test'),
  recordAgentTurnUsage: vi.fn().mockResolvedValue(undefined),
  finishAgentTurn: vi.fn().mockResolvedValue(undefined),
  EVENT_TYPES: {
    NEWS_INGESTED: 'news.ingested',
    SIGNAL_SCORED: 'signal.scored',
    ENTITY_MAPPED: 'entity.mapped',
    THREAD_LINKED: 'thread.linked',
    AGENT_QUERY: 'agent.query',
  },
}));

const llm = vi.hoisted(() => ({
  chatCompletion: vi.fn(),
}));

const llmConfig = vi.hoisted(() => ({
  getEffectiveLlmConfig: vi.fn().mockResolvedValue({
    apiKey: 'test-key',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-v4-flash',
  }),
  PRICING: { inputPerMillion: 1, outputPerMillion: 2, currency: '¥' },
}));

// 保留真实 db 查询函数（tools 依赖），仅覆盖写入/副作用函数
vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return { ...actual, ...db };
});
vi.mock('../llm/client', () => llm);
vi.mock('../llm/config', () => llmConfig);
vi.mock('./session', () => ({
  loadAgentContext: vi.fn().mockResolvedValue([]),
  estimateContextTokens: vi.fn().mockReturnValue(0),
  loadAgentMemoryPrompt: vi.fn().mockResolvedValue(''),
}));
vi.mock('./personal-context', () => ({
  loadPersonalContextPrompt: vi.fn().mockResolvedValue(''),
}));

import { tryParseToolCall, runAgentTurn } from './loop';

describe('tryParseToolCall', () => {
  it('解析纯 JSON 工具调用', () => {
    const result = tryParseToolCall('{"tool":"search_news","args":{"query":"存储"}}');
    expect(result).toEqual({ tool: 'search_news', args: { query: '存储' } });
  });

  it('解析 ```json 代码块包裹的工具调用', () => {
    const result = tryParseToolCall('```json\n{"tool":"get_event_threads","args":{}}\n```');
    expect(result?.tool).toBe('get_event_threads');
  });

  it('非 JSON 文本视为最终回答（返回 null）', () => {
    expect(tryParseToolCall('存储涨价链条目前处于发酵阶段。')).toBeNull();
  });

  it('JSON 但缺少 tool 字段返回 null', () => {
    expect(tryParseToolCall('{"foo":"bar"}')).toBeNull();
  });

  it('散文里引用工具调用 JSON 不解析（避免误执行）', () => {
    expect(tryParseToolCall('好的，模型输出了 {"tool":"search_news","args":{"query":"存储"}}，但显示异常。')).toBeNull();
  });

  it('说明文字 + 独立末行工具 JSON 可解析', () => {
    const r = tryParseToolCall(
      '让我换个方式，直接搜索存储涨价相关的新闻信号。\n{"tool":"search_news","args":{"query":"存储涨价","hoursBack":720}}'
    );
    expect(r?.tool).toBe('search_news');
    expect(r?.args).toMatchObject({ query: '存储涨价' });
  });

  it('截断的 JSON 工具调用被修复补全为合法调用', () => {
    const r = tryParseToolCall('{"tool":"get_industry_heatmap","args":{"');
    expect(r?.tool).toBe('get_industry_heatmap');
  });

  it('无法修复的 JSON 形状返回 null（交由格式错误回喂）', () => {
    expect(tryParseToolCall('{"tool":')).toBeNull();
  });
});

describe('runAgentTurn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.createAgentSession.mockResolvedValue(1);
  });

  it('工具调用 → 结果回喂 → 最终回答（2 步）', async () => {
    llm.chatCompletion
      .mockResolvedValueOnce({ content: '{"tool":"search_news","args":{"query":"存储"}}' })
      .mockResolvedValueOnce({ content: '存储行业近期有 5 条信号，平均分 4.2。' });

    const result = await runAgentTurn({ userMessage: '存储现在什么情况？' });

    expect(result.reply).toContain('存储行业');
    expect(result.steps).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.toolLog).toHaveLength(1);
    expect(result.toolLog[0].name).toBe('search_news');
    expect(result.toolLog[0].ok).toBe(true);
    // 全程持久化（模型可见即记录）：user + 工具调用 + 工具结果 + 最终回答
    expect(db.appendAgentMessage).toHaveBeenCalledTimes(4);
    expect(db.logEvent).toHaveBeenCalled();
  });

  it('原生 DSML 块转成真实工具调用，流式阶段不漏标记', async () => {
    const leaked =
      '<||DSML||calls><||DSML||invoke name="search_news"><||DSML||parameter name="args" string="false">{"query":"海光信息"}</||DSML||parameter></||DSML||invoke><||DSML||invoke name="search_news"><||DSML||parameter name="args" string="false">{"query":"国产CPU"}</||DSML||parameter></||DSML||invoke></||DSML||calls>';
    const events: Array<{ type: string }> = [];
    llm.chatCompletion
      .mockImplementationOnce(async (opts: { onDelta?: (t: string) => void }) => {
        // 标记被拆成两个 delta：半截与完整串都不能透给前端
        opts.onDelta?.('<||DSM');
        opts.onDelta?.(leaked.slice('<||DSM'.length));
        return { content: leaked };
      })
      .mockResolvedValueOnce({ content: '海光信息与国产CPU近期均有信号。' });

    const result = await runAgentTurn({
      userMessage: '查海光信息和国产CPU',
      onEvent: (e) => events.push(e),
    });

    expect(result.toolLog.map((t) => t.name)).toEqual(['search_news', 'search_news']);
    expect(result.toolLog.every((t) => t.ok)).toBe(true);
    expect(events.filter((e) => e.type === 'delta')).toHaveLength(0);
    expect(result.reply).toBe('海光信息与国产CPU近期均有信号。');
  });

  it('一次输出多个 JSON 工具调用 → 全部执行并逐条回喂', async () => {
    const batch =
      '{"tool":"search_news","args":{"query":"铜"}}' +
      '{"tool":"search_news","args":{"query":"AI 算力"}}';
    llm.chatCompletion
      .mockResolvedValueOnce({ content: batch })
      .mockResolvedValueOnce({ content: '铜与 AI 算力均有信号。' });

    const result = await runAgentTurn({ userMessage: '批量查铜和 AI 算力' });

    expect(result.steps).toBe(2);
    expect(result.toolLog.map((t) => t.name)).toEqual(['search_news', 'search_news']);
    expect(result.toolLog.every((t) => t.ok)).toBe(true);
    // 每个调用单独落库，不能把整批原文挂到每条结果上
    const stored = db.appendAgentMessage.mock.calls.map((c) => c[2]);
    expect(stored.filter((c) => c === batch)).toHaveLength(0);
    expect(stored.filter((c) => typeof c === 'string' && c.startsWith('{"tool":"search_news"'))).toHaveLength(2);
    expect(stored.filter((c) => typeof c === 'string' && c.includes('结果】'))).toHaveLength(2);
  });

  it('触顶总结含交易指令 → 先合规改写并使用改写结果', async () => {
    process.env.AGENT_MAX_STEPS = '4';
    const toolJson = '{"tool":"search_news","args":{"query":"铜"}}';
    llm.chatCompletion
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: '铜板块景气向上，建议买入紫金矿业，目标价 28 元。' })
      .mockResolvedValueOnce({ content: '铜板块处于景气验证阶段；关注加工费与库存，若加工费继续下行则逻辑走弱。' });

    try {
      const result = await runAgentTurn({ userMessage: '分析铜' });

      expect(result.truncated).toBe(true);
      expect(result.toolLog).toHaveLength(4);
      expect(result.steps).toBe(7);
      expect(result.reply).toContain('景气验证阶段');
      expect(result.reply).not.toContain('建议买入');
    } finally {
      delete process.env.AGENT_MAX_STEPS;
    }
  });

  it('合规改写后仍有交易指令 → 使用固定拦截文案', async () => {
    process.env.AGENT_MAX_STEPS = '4';
    const toolJson = '{"tool":"search_news","args":{"query":"铜"}}';
    llm.chatCompletion
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: '建议加仓铜板块，止损 8%。' })
      .mockResolvedValueOnce({ content: '建议加仓铜板块，止损 8%。' });

    try {
      const result = await runAgentTurn({ userMessage: '分析铜' });

      expect(result.truncated).toBe(true);
      expect(result.reply).toContain('模型总结包含缺少数据依据的交易建议或操作指令，已拦截');
      expect(result.reply).not.toContain('建议加仓');
    } finally {
      delete process.env.AGENT_MAX_STEPS;
    }
  });

  it('最终回答含明确数据依据的建议 → 直接放行', async () => {
    const reply =
      '据今日收盘简报，上证指数收涨 0.8%，半导体板块主力资金净流入 32 亿元，北方华创三季度营收同比 +35%；可分批买入北方华创，止损 8%，若订单增速跌破 20% 则逻辑失效。';
    llm.chatCompletion.mockResolvedValueOnce({ content: reply });

    const result = await runAgentTurn({ userMessage: '半导体有个股值得买入吗？' });

    expect(result.steps).toBe(1);
    expect(result.reply).toContain('可分批买入北方华创');
    expect(db.appendAgentMessage.mock.calls.some((c) => String(c[2]).includes('【合规】'))).toBe(false);
  });

  it('最终回答的交易建议缺少数据依据 → 先回喂改写', async () => {
    llm.chatCompletion
      .mockResolvedValueOnce({ content: '建议买入存储龙头。' })
      .mockResolvedValueOnce({ content: '存储链条处于验证阶段，建议关注批价与库存变化。' });

    const result = await runAgentTurn({ userMessage: '存储能买吗？' });

    expect(result.steps).toBe(2);
    expect(result.reply).toContain('验证阶段');
    expect(db.appendAgentMessage.mock.calls.some((c) => String(c[2]).includes('缺少明确的、基于数据分析的依据'))).toBe(true);
  });

  it('未知工具名 → 告知模型重试 → 模型给出最终回答', async () => {
    llm.chatCompletion
      .mockResolvedValueOnce({ content: '{"tool":"nonexistent","args":{}}' })
      .mockResolvedValueOnce({ content: '抱歉，我换个方式回答。' });

    const result = await runAgentTurn({ sessionId: 5, userMessage: '测试' });

    expect(result.steps).toBe(2);
    expect(result.reply).toContain('抱歉');
    // 工具不存在的反馈消息也持久化
    expect(db.appendAgentMessage.mock.calls.some((c) => c[2].includes('工具不存在'))).toBe(true);
  });

  it('参数前校验：缺必填参数 → 回喂模型重试', async () => {
    llm.chatCompletion
      .mockResolvedValueOnce({ content: '{"tool":"search_news","args":{}}' })
      .mockResolvedValueOnce({ content: '{"tool":"search_news","args":{"query":"存储"}}' })
      .mockResolvedValueOnce({ content: '存储行业近期有 5 条信号。' });

    const result = await runAgentTurn({ userMessage: '存储' });

    expect(result.steps).toBe(3);
    expect(result.toolLog).toHaveLength(1); // 只有第二次（合法）调用执行了工具
    expect(result.reply).toContain('存储行业');
    // 反馈以 system 角色持久化：历史重放渲染为居中提示，而非伪用户气泡
    expect(db.appendAgentMessage.mock.calls.some((c) => c[1] === 'system' && c[2].includes('参数错误'))).toBe(true);
  });

  it('截断/损坏的 JSON 工具调用 → 【格式错误】回喂重试 → 最终回答（用户不再看到原始截断 JSON）', async () => {
    llm.chatCompletion
      .mockResolvedValueOnce({ content: '{"tool":' })
      .mockResolvedValueOnce({ content: '{"tool":"search_news","args":{"query":"存储"}}' })
      .mockResolvedValueOnce({ content: '存储行业近期信号最强。' });

    const result = await runAgentTurn({ userMessage: '存储现在什么情况？' });

    expect(result.steps).toBe(3);
    expect(result.toolLog).toHaveLength(1);
    expect(result.reply).toBe('存储行业近期信号最强。');
    // 格式错误反馈以 system 角色持久化；截断 JSON 绝不以 assistant 落库
    expect(db.appendAgentMessage.mock.calls.some((c) => c[1] === 'system' && c[2].includes('格式错误'))).toBe(true);
    expect(db.appendAgentMessage.mock.calls.some((c) => c[2] === '{"tool":')).toBe(false);
  });

  it('散文引用工具 JSON 的回答不执行工具，直接作为最终回答', async () => {
    llm.chatCompletion.mockResolvedValueOnce({ content: '之前模型输出了 {"tool":"search_news","args":{"query":"存储"}}，但那是一次异常显示。' });

    const result = await runAgentTurn({ userMessage: '为什么显示 JSON' });

    expect(result.steps).toBe(1);
    expect(result.toolLog).toHaveLength(0);
    expect(result.reply).toContain('异常显示');
  });

  it('JSON 后校正：尾逗号等损坏 JSON 仍可解析为工具调用', async () => {
    llm.chatCompletion
      .mockResolvedValueOnce({ content: '{"tool":"search_news","args":{"query":"存储",}}' })
      .mockResolvedValueOnce({ content: '好的。' });

    const result = await runAgentTurn({ userMessage: '存储' });

    expect(result.toolLog).toHaveLength(1);
    expect(result.toolLog[0].name).toBe('search_news');
    expect(result.toolLog[0].ok).toBe(true);
    expect(result.reply).toBe('好的。');
  });

  it('回测无数据 → 返回提示文本，工具记为成功', async () => {
    // getBacktestByIndustry 已 mock（[]），不再依赖真实 DB 状态
    llm.chatCompletion
      .mockResolvedValueOnce({ content: '{"tool":"get_backtest","args":{"industry":"__不存在__"}}' })
      .mockResolvedValueOnce({ content: '好的。' });

    const result = await runAgentTurn({ userMessage: '回测' });
    expect(result.toolLog[0].ok).toBe(true);
    expect(result.toolLog[0].summary).toContain('暂无回测数据');
  });

  it('工具执行抛错 → ok=false 且模型仍可继续', async () => {
    db.getEventThreadById.mockRejectedValueOnce(new Error('db boom'));
    llm.chatCompletion
      .mockResolvedValueOnce({ content: '{"tool":"watch_event","args":{"eventId":1}}' })
      .mockResolvedValueOnce({ content: '好的。' });

    const result = await runAgentTurn({ userMessage: '看下事件1' });

    expect(result.toolLog[0].name).toBe('watch_event');
    expect(result.toolLog[0].ok).toBe(false);
    expect(result.toolLog[0].summary).toContain('db boom');
    expect(result.reply).toBe('好的。');
  });

  it('步数上限触发截断并尝试总结', async () => {
    process.env.AGENT_MAX_STEPS = '4';
    const toolJson = '{"tool":"search_news","args":{"query":"循环"}}';
    llm.chatCompletion
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: '基于已有数据的总结。' });

    try {
      const result = await runAgentTurn({ userMessage: '一直调用工具' });

      expect(result.truncated).toBe(true);
      expect(result.toolLog).toHaveLength(4);
      expect(result.reply).toContain('基于已有数据的总结');
    } finally {
      delete process.env.AGENT_MAX_STEPS;
    }
  });

  it('触顶总结逐块流式推送 delta，且先于 done 到达', async () => {
    process.env.AGENT_MAX_STEPS = '4';
    const toolJson = '{"tool":"search_news","args":{"query":"铜"}}';
    const events: Array<{ type: string; text?: string }> = [];
    llm.chatCompletion
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockImplementationOnce(async (opts: { onDelta?: (t: string) => void }) => {
        opts.onDelta?.('基于已有数据');
        opts.onDelta?.('的总结。');
        return { content: '基于已有数据的总结。' };
      });

    try {
      const result = await runAgentTurn({
        userMessage: '分析铜',
        onEvent: (e) => events.push(e as { type: string; text?: string }),
      });

      const types = events.map((e) => e.type);
      const deltas = events.filter((e) => e.type === 'delta').map((e) => e.text);
      expect(deltas[0]).toContain('本轮工具调用较多');
      expect(deltas.slice(1)).toEqual(['基于已有数据', '的总结。']);
      expect(types.lastIndexOf('delta')).toBeLessThan(types.indexOf('done'));
      expect(result.truncated).toBe(true);
      expect(result.reply).toContain('基于已有数据的总结');
    } finally {
      delete process.env.AGENT_MAX_STEPS;
    }
  });

  it('触顶总结合规改写：重试前发 answer_reset 并重新流式', async () => {
    process.env.AGENT_MAX_STEPS = '4';
    const toolJson = '{"tool":"search_news","args":{"query":"铜"}}';
    const events: Array<{ type: string; text?: string }> = [];
    llm.chatCompletion
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockResolvedValueOnce({ content: toolJson })
      .mockImplementationOnce(async (opts: { onDelta?: (t: string) => void }) => {
        opts.onDelta?.('铜板块景气向上，建议买入紫金矿业。');
        return { content: '铜板块景气向上，建议买入紫金矿业。' };
      })
      .mockImplementationOnce(async (opts: { onDelta?: (t: string) => void }) => {
        opts.onDelta?.('铜板块处于景气验证阶段。');
        return { content: '铜板块处于景气验证阶段。' };
      });

    try {
      const result = await runAgentTurn({
        userMessage: '分析铜',
        onEvent: (e) => events.push(e as { type: string; text?: string }),
      });

      const violating = events.findIndex((e) => e.type === 'delta' && e.text?.includes('建议买入'));
      const fixed = events.findIndex((e) => e.type === 'delta' && e.text?.includes('景气验证阶段'));
      expect(violating).toBeGreaterThan(-1);
      expect(fixed).toBeGreaterThan(violating);
      expect(events.slice(violating + 1, fixed).some((e) => e.type === 'answer_reset')).toBe(true);
      expect(result.reply).toContain('景气验证阶段');
      expect(result.reply).not.toContain('建议买入');
    } finally {
      delete process.env.AGENT_MAX_STEPS;
    }
  });

  it('最终回答合规改写前发 answer_reset，避免前后两版拼接渲染', async () => {
    const events: Array<{ type: string; text?: string }> = [];
    llm.chatCompletion
      .mockImplementationOnce(async (opts: { onDelta?: (t: string) => void }) => {
        opts.onDelta?.('建议买入存储龙头。');
        return { content: '建议买入存储龙头。' };
      })
      .mockImplementationOnce(async (opts: { onDelta?: (t: string) => void }) => {
        opts.onDelta?.('存储链条处于验证阶段。');
        return { content: '存储链条处于验证阶段。' };
      });

    const result = await runAgentTurn({
      userMessage: '存储能买吗？',
      onEvent: (e) => events.push(e as { type: string; text?: string }),
    });

    const violating = events.findIndex((e) => e.type === 'delta' && e.text?.includes('建议买入'));
    const fixed = events.findIndex((e) => e.type === 'delta' && e.text?.includes('验证阶段'));
    expect(violating).toBeGreaterThan(-1);
    expect(fixed).toBeGreaterThan(violating);
    expect(events.slice(violating + 1, fixed).some((e) => e.type === 'answer_reset')).toBe(true);
    expect(result.reply).toContain('验证阶段');
  });

  it('未配置 API key 时抛错', async () => {
    llmConfig.getEffectiveLlmConfig.mockResolvedValueOnce({
      apiKey: '',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-v4-flash',
    });
    await expect(runAgentTurn({ userMessage: 'hi' })).rejects.toThrow('LLM_API_KEY');
  });
});
