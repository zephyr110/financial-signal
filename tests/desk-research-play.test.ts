import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'

/**
 * 研究任务（Playbook）：计划确定性生成、确认门、同日去重与失败重排，
 * 以及执行时把计划问题注入深挖并留下可追溯的步骤。
 */

const mock = vi.hoisted(() => {
  const state = { apiKey: '', replies: [] as string[] }
  return {
    state,
    chatCompletion: vi.fn(async () => ({
      content: state.replies.shift() || '已完成研究。',
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    })),
    getEffectiveLlmConfig: vi.fn(async () => ({
      apiKey: state.apiKey,
      baseUrl: 'https://example.com/v1',
      model: 'test-model',
    })),
  }
})

vi.mock('../lib/llm/client', () => ({ chatCompletion: mock.chatCompletion }))
vi.mock('../lib/llm/config', () => ({
  getEffectiveLlmConfig: mock.getEffectiveLlmConfig,
  PRICING: { inputPerMillion: 1, outputPerMillion: 2, currency: '¥' },
}))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-research-play-test-'))
const failingFetch = (async () => new Response('', { status: 503 })) as typeof fetch

let demo: typeof import('../lib/cockpit/demo')
let engine: typeof import('../lib/desk/engine')
let dbModule: typeof import('../lib/db')
let inv: typeof import('../lib/desk/investigation')
let play: typeof import('../lib/desk/research-play')

const day = (iso: string) => new Date(iso)

describe('desk research play', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    delete process.env.LLM_API_KEY
    process.env.NEWS_DB_PATH = path.join(dir, 'research-play.db')
    vi.resetModules()
    demo = await import('../lib/cockpit/demo')
    engine = await import('../lib/desk/engine')
    dbModule = await import('../lib/db')
    inv = await import('../lib/desk/investigation')
    play = await import('../lib/desk/research-play')
    await demo.ensureCockpitDemoSeed()
    await engine.refreshDesk({ tradeDate: demo.DEMO_TRADE_DATE, fetchImpl: failingFetch })

    // 行业计划要求近 60 天有聚合数据；用当天日期写一条，避免测试随示例日期过期。
    const db = await dbModule.getDb()
    await db.execute({
      sql: `INSERT OR REPLACE INTO industry_daily
              (trade_date, industry, source_id, computed_at)
            VALUES (date('now'), '测试行业', 'test', ?)`,
      args: [new Date().toISOString()],
    })
  })

  beforeEach(() => {
    mock.state.apiKey = ''
    mock.state.replies = []
    mock.chatCompletion.mockClear()
  })

  it('个股计划包含名称、行业、问题与预算，不写库', async () => {
    const plan = await play.buildResearchPlan({ template: 'symbol_track', code: '600519.SH' })
    expect(plan.template).toBe('symbol_track')
    expect(plan.symbolCode).toBe('600519.SH')
    expect(plan.title).toContain('示例白酒')
    expect(plan.industry).toBe('食品饮料')
    expect(plan.questions).toHaveLength(5)
    expect(plan.questions[2]).toContain('食品饮料')
    expect(plan.sources.some((source) => source.includes('日线'))).toBe(true)
    expect(plan.estimate.maxTurns).toBe(8)
    expect(plan.estimate.note).toContain('计划阶段不调用模型')

    const db = await dbModule.getDb()
    const rows = await db.execute('SELECT COUNT(*) AS n FROM desk_investigations')
    expect(Number(rows.rows[0].n)).toBe(0)
    expect(mock.chatCompletion).not.toHaveBeenCalled()
  })

  it('补充关注进入计划问题，超过长度上限被拒绝', async () => {
    const plan = await play.buildResearchPlan({
      template: 'symbol_track',
      code: '600519.SH',
      focus: '渠道库存与批价',
    })
    expect(plan.questions).toHaveLength(6)
    expect(plan.questions[5]).toContain('渠道库存与批价')
    expect(plan.focus).toBe('渠道库存与批价')

    await expect(play.buildResearchPlan({
      template: 'symbol_track',
      code: '600519.SH',
      focus: 'x'.repeat(121),
    })).rejects.toThrow('最多 120 字')
  })

  it('模板、标的与行业都按库校验，未知目标明确报错', async () => {
    await expect(play.buildResearchPlan({ template: 'unknown' })).rejects.toThrow('研究模板无效')
    await expect(play.buildResearchPlan({ template: 'symbol_track' })).rejects.toThrow('需要股票代码')
    await expect(play.buildResearchPlan({
      template: 'symbol_track',
      code: '688999.SH',
    })).rejects.toThrow('未收录')
    await expect(play.buildResearchPlan({ template: 'industry_event' })).rejects.toThrow('需要行业名称')
    await expect(play.buildResearchPlan({
      template: 'industry_event',
      industry: '不存在的行业',
    })).rejects.toThrow('没有「不存在的行业」的行业数据')
  })

  it('行业事件计划围绕广度、产业链与反方问题展开', async () => {
    const plan = await play.buildResearchPlan({ template: 'industry_event', industry: '测试行业' })
    expect(plan.title).toBe('测试行业事件追踪')
    expect(plan.symbolCode).toBeUndefined()
    expect(plan.questions).toHaveLength(5)
    expect(plan.questions[1]).toContain('测试行业')
    expect(plan.sources.some((source) => source.includes('测试行业'))).toBe(true)
  })

  it('同日同目标同关注点合并；关注点不同则新建', async () => {
    const now = day('2026-12-13T02:00:00.000Z')
    const first = await play.createResearchPlay({ template: 'symbol_track', code: '600519.SH' }, now)
    expect(first.created).toBe(true)
    expect(first.investigation.status).toBe('queued')
    expect(first.investigation.approvedAt).toBeTruthy()
    expect(first.investigation.plan?.questions).toHaveLength(5)
    expect(first.investigation.symbolCode).toBe('600519.SH')

    const again = await play.createResearchPlay({ template: 'symbol_track', code: '600519.SH' }, now)
    expect(again.created).toBe(false)
    expect(again.investigation.id).toBe(first.investigation.id)

    const focused = await play.createResearchPlay({
      template: 'symbol_track',
      code: '600519.SH',
      focus: '渠道库存',
    }, now)
    expect(focused.created).toBe(true)
    expect(focused.investigation.id).not.toBe(first.investigation.id)
  })

  it('失败的研究任务在确认时重新排队，步骤保留', async () => {
    const now = day('2026-12-13T03:00:00.000Z')
    const first = await play.createResearchPlay({ template: 'symbol_track', code: '000858.SZ' }, now)
    const db = await dbModule.getDb()
    await db.execute({
      sql: "UPDATE desk_investigations SET status = 'failed', error_message = '模拟失败', progress = 40 WHERE id = ?",
      args: [first.investigation.id],
    })

    const retried = await play.createResearchPlay({ template: 'symbol_track', code: '000858.SZ' }, now)
    expect(retried.created).toBe(true)
    expect(retried.investigation.id).toBe(first.investigation.id)
    expect(retried.investigation.status).toBe('queued')
    expect(retried.investigation.errorMessage).toBeUndefined()
    expect(retried.investigation.progress).toBe(0)
  })

  it('未确认的计划不能执行；确认后按计划问题执行并落库', async () => {
    const created = await play.createResearchPlay(
      { template: 'symbol_track', code: '600519.SH', focus: '确认门' },
      day('2026-12-14T02:00:00.000Z'),
    )
    const db = await dbModule.getDb()
    await db.execute({ sql: 'UPDATE desk_investigations SET approved_at = NULL WHERE id = ?', args: [created.investigation.id] })
    await expect(inv.runInvestigation(created.investigation.id)).rejects.toThrow('研究计划尚未确认')
    const still = await inv.getInvestigation(created.investigation.id)
    expect(still?.status).toBe('queued')

    await db.execute({
      sql: 'UPDATE desk_investigations SET approved_at = ? WHERE id = ?',
      args: [new Date().toISOString(), created.investigation.id],
    })
    const done = await inv.runInvestigation(created.investigation.id)
    expect(done.status).toBe('succeeded')
    const planStep = done.steps.find((step) => step.kind === 'plan')
    expect(planStep?.digest).toContain('研究任务：示例白酒')
    expect(planStep?.digest).toContain('1. ')
    expect(planStep?.digest).toContain('确认门')
    expect(done.steps.some((step) => step.kind === 'evidence')).toBe(true)
    expect(done.conclusion).toContain('证据引用')
    expect(mock.chatCompletion).not.toHaveBeenCalled()
  })

  it('有模型时把逐条回答要求与计划问题一起注入', async () => {
    mock.state.apiKey = 'test-key'
    mock.state.replies = ['按计划逐条回答：一、经营无新增变化；二、价格处于区间中部。']

    const created = await play.createResearchPlay(
      { template: 'symbol_track', code: '600519.SH', focus: '模型注入' },
      day('2026-12-15T02:00:00.000Z'),
    )
    const done = await inv.runInvestigation(created.investigation.id)

    expect(done.status).toBe('succeeded')
    expect(mock.chatCompletion).toHaveBeenCalledTimes(1)
    const messages = (mock.chatCompletion.mock.calls[0] as unknown as [
      { messages: Array<{ role: string; content: string }> },
    ])[0].messages
    expect(messages[0].content).toContain('结构化研究任务')
    expect(messages[0].content).toContain('逐条回答')
    expect(messages[1].content).toContain('研究计划（必须逐条回答）')
    expect(messages[1].content).toContain('最近一个季度的经营与指引有哪些已确认变化')
    expect(messages[1].content).toContain('模型注入')
    expect(done.conclusion).toContain('按计划逐条回答')
    expect(done.plan?.focus).toBe('模型注入')
  })

  it('列表只返回带计划的研究任务', async () => {
    const db = await dbModule.getDb()
    await db.execute({
      sql: `INSERT INTO desk_investigations
              (id, lane, status, trigger_reason, question, budget_json, dedupe_key, created_at)
            VALUES ('plain-inv', 'interactive', 'queued', '普通调查', '普通问题', '{}', 'plain-inv', ?)`,
      args: [new Date().toISOString()],
    })
    const plays = await play.listResearchPlays(50)
    expect(plays.length).toBeGreaterThan(0)
    expect(plays.every((item) => item.plan)).toBe(true)
    expect(plays.map((item) => item.id)).not.toContain('plain-inv')
  })

  afterAll(async () => {
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
