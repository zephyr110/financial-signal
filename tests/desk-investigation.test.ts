import path from 'path'
import os from 'os'
import fs from 'fs'
import crypto from 'crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

/**
 * P10：预警深挖的预算、降级、证据引用、去重与反馈。
 */

const mock = vi.hoisted(() => {
  const state = { apiKey: '', replies: [] as string[] }
  return {
    state,
    chatCompletion: vi.fn(async () => ({
      content: state.replies.shift() || '已完成核查。',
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-investigation-test-'))
let demo: typeof import('../lib/cockpit/demo')
let engine: typeof import('../lib/desk/engine')
let repo: typeof import('../lib/desk/repo')
let dbModule: typeof import('../lib/db')
let inv: typeof import('../lib/desk/investigation')
let format: typeof import('../lib/cockpit/format')

const failingFetch = (async () => new Response('', { status: 503 })) as typeof fetch
let alertId = ''
let alertIndustry = ''

describe('desk investigation', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    delete process.env.LLM_API_KEY
    process.env.NEWS_DB_PATH = path.join(dir, 'investigation.db')
    vi.resetModules()
    demo = await import('../lib/cockpit/demo')
    engine = await import('../lib/desk/engine')
    repo = await import('../lib/desk/repo')
    dbModule = await import('../lib/db')
    inv = await import('../lib/desk/investigation')
    format = await import('../lib/cockpit/format')
    await demo.ensureCockpitDemoSeed()
    await engine.refreshDesk({ tradeDate: demo.DEMO_TRADE_DATE, fetchImpl: failingFetch })
    const alerts = await repo.listAlerts({ status: 'open', limit: 10 })
    const target = alerts.find((alert) => alert.industry) || alerts[0]
    alertId = target.id
    alertIndustry = target.industry || ''

    // 反方核查的固定样本：近期负面文档，按行业标题命中
    const db = await dbModule.getDb()
    await db.execute({
      sql: `INSERT INTO source_documents
              (id, source_id, doc_type, title, published_at, full_text, metadata_json, fetched_at)
            VALUES ('counter-test-doc', 'exchange', 'announcement', ?, ?, '业绩不及预期，股东减持', '{"note":"counter-test"}', ?)`,
      args: [`${alertIndustry || '半导体'}样本公司业绩不及预期`, new Date().toISOString(), new Date().toISOString()],
    })
  })

  beforeEach(() => {
    mock.state.apiKey = ''
    mock.state.replies = []
    mock.chatCompletion.mockClear()
  })

  it('触发评分随严重度、类别、证据与行业递增', () => {
    const low = inv.investigationTrigger({ severity: 'info', category: 'other', evidence: [] })
    const high = inv.investigationTrigger({
      severity: 'critical',
      category: 'policy',
      industry: '半导体',
      evidence: [{}, {}],
    })
    expect(high.score).toBeGreaterThan(low.score)
    expect(high.reasons.length).toBeGreaterThanOrEqual(3)
  })

  it('无 LLM 时确定性降级：结论带证据引用并成功收口', async () => {
    const { investigation, created } = await inv.createInvestigation({ alertId, manual: true })
    expect(created).toBe(true)
    expect(investigation.status).toBe('queued')
    expect(investigation.question).toContain('核实预警')
    expect(investigation.alertId).toBe(alertId)

    const done = await inv.runInvestigation(investigation.id)
    expect(done.status).toBe('succeeded')
    expect(done.conclusion).toContain('证据引用')
    expect(done.conclusion).toContain(alertIndustry)
    expect(done.steps.some((step) => step.kind === 'evidence')).toBe(true)
    expect(done.steps.some((step) => step.kind === 'counter')).toBe(true)
    expect(done.steps.some((step) => step.kind === 'conclusion')).toBe(true)
    expect(done.conclusion).toContain('反方核验')
    expect(done.confidence).toBeTruthy()
    expect(done.evidenceStrength).toBeTruthy()
    expect(done.progress).toBe(100)
    expect(mock.chatCompletion).not.toHaveBeenCalled()
  })

  it('反方证据做确定性核查，不增加模型调用', async () => {
    const counter = await inv.collectCounterEvidence({ industry: alertIndustry || undefined })
    expect(counter.digest).toContain('反方核查')
    expect(counter.refs.some((ref) => ref.kind === 'counter')).toBe(true)
    expect(mock.chatCompletion).not.toHaveBeenCalled()
  })

  it('陈旧外盘不进入反方证据与主证据', async () => {
    const db = await dbModule.getDb()
    const now = Date.now()
    const iso = (ms: number) => new Date(ms).toISOString()
    await db.execute({
      sql: `INSERT INTO overseas_quotes
              (symbol, trade_time, price, previous_close, change_pct, source_id, delay_minutes, is_demo, fetched_at)
            VALUES ('_FRESHX', ?, 100, 101, -1, 'cboe', 15, 0, ?)`,
      args: [iso(now - 3600_000), iso(now)],
    })
    await db.execute({
      sql: `INSERT INTO overseas_quotes
              (symbol, trade_time, price, previous_close, change_pct, source_id, delay_minutes, is_demo, fetched_at)
            VALUES ('_STALEX', ?, 100, 105, -5, 'cboe', 15, 0, ?)`,
      args: [iso(now - 10 * 24 * 3600_000), iso(now)],
    })
    const industryRow = await db.execute({ sql: 'SELECT industry FROM industry_daily LIMIT 1', args: [] })
    const industry = alertIndustry || String(industryRow.rows[0]?.industry || '')
    expect(industry).toBeTruthy()

    const counter = await inv.collectCounterEvidence({ industry })
    expect(counter.digest).toContain('_FRESHX')
    expect(counter.digest).not.toContain('_STALEX')

    const evidence = await inv.collectEvidence({ industry })
    expect(evidence.digest).toContain('_FRESHX')
    expect(evidence.digest).not.toContain('_STALEX')
  })

  it('同一预警同一天重复深挖复用既有调查', async () => {
    const again = await inv.createInvestigation({ alertId, manual: true })
    expect(again.created).toBe(false)
    const items = await inv.listInvestigations({ limit: 10 })
    expect(items.filter((item) => item.alertId === alertId && item.status === 'succeeded')).toHaveLength(1)
  })

  it('同一预警同一天但问题不同 → 新建调查，不复用旧结论', async () => {
    const a = await inv.createInvestigation({ alertId, manual: true, question: '问题 A' })
    const b = await inv.createInvestigation({ alertId, manual: true, question: '问题 B' })
    expect(a.created).toBe(true)
    expect(b.created).toBe(true)
    expect(b.investigation.id).not.toBe(a.investigation.id)
  })

  it('判断不存在时拒绝入队', async () => {
    await expect(
      inv.createInvestigation({ judgmentId: 'no-such-judgment', manual: true }),
    ).rejects.toThrow('判断不存在')
    const db = await dbModule.getDb()
    const row = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM desk_investigations WHERE judgment_id = ?',
      args: ['no-such-judgment'],
    })
    expect(Number(row.rows[0].n)).toBe(0)
  })

  it('自动深挖按刷新交易日去重，服务端按 alertId 精确查找', async () => {
    const first = await inv.createInvestigation({ alertId, manual: false, dedupeDate: '2026-01-05' })
    expect(first.created).toBe(true)
    const sameDay = await inv.createInvestigation({ alertId, manual: false, dedupeDate: '2026-01-05' })
    expect(sameDay.created).toBe(false)
    expect(sameDay.investigation.id).toBe(first.investigation.id)
    const nextDay = await inv.createInvestigation({ alertId, manual: false, dedupeDate: '2026-01-06' })
    expect(nextDay.created).toBe(true)

    const found = await inv.listInvestigations({ alertId, limit: 1 })
    expect(found).toHaveLength(1)
    expect(found[0].alertId).toBe(alertId)
  })

  it('自动深挖同日失败不重试，手动深挖可重试失败的调查', async () => {
    const db = await dbModule.getDb()
    const auto = await inv.createInvestigation({ alertId, manual: false, dedupeDate: '2026-02-02' })
    expect(auto.created).toBe(true)
    await db.execute({
      sql: "UPDATE desk_investigations SET status = 'failed', error_message = '模拟失败' WHERE id = ?",
      args: [auto.investigation.id],
    })
    const autoAgain = await inv.createInvestigation({ alertId, manual: false, dedupeDate: '2026-02-02' })
    expect(autoAgain.created).toBe(false)
    expect(autoAgain.investigation.status).toBe('failed')

    const question = '重试同一个样本问题'
    const manual = await inv.createInvestigation({ alertId, manual: true, dedupeDate: '2026-02-02', question })
    expect(manual.created).toBe(true)
    await db.execute({
      sql: "UPDATE desk_investigations SET status = 'failed', error_message = '模拟失败' WHERE id = ?",
      args: [manual.investigation.id],
    })
    const retried = await inv.createInvestigation({ alertId, manual: true, dedupeDate: '2026-02-02', question })
    expect(retried.created).toBe(true)
    expect(retried.investigation.id).toBe(manual.investigation.id)
    expect(retried.investigation.status).toBe('queued')
    expect(retried.investigation.errorMessage).toBeUndefined()
    expect(retried.investigation.progress).toBe(0)

    // 已回到队列的同一问题不再 requeue：UPDATE 带 status='failed' 守卫。
    const queuedAgain = await inv.createInvestigation({ alertId, manual: true, dedupeDate: '2026-02-02', question })
    expect(queuedAgain.created).toBe(false)
    expect(queuedAgain.investigation.id).toBe(manual.investigation.id)
    expect(queuedAgain.investigation.status).toBe('queued')
  })

  it('有 LLM 时按预算调用只读工具，工具引用进入结论', async () => {
    mock.state.apiKey = 'test-key'
    mock.state.replies = [
      JSON.stringify({ tool: 'get_industry_metrics', args: { industry: alertIndustry } }),
      '行业与文档证据同向，仍需跟踪后续广度变化。',
    ]

    const alerts = await repo.listAlerts({ status: 'open', limit: 10 })
    const target = alerts.find((alert) => alert.id !== alertId) || alerts[0]
    const db = await dbModule.getDb()
    // 制造独立目标，避免命中上一条人工调查的当日去重
    await db.execute({ sql: 'DELETE FROM desk_investigations WHERE alert_id = ?', args: [target.id] })
    const { investigation } = await inv.createInvestigation({ alertId: target.id, manual: true })
    const done = await inv.runInvestigation(investigation.id)

    expect(done.status).toBe('succeeded')
    expect(mock.chatCompletion.mock.calls.length).toBe(2)
    const toolStep = done.steps.find((step) => step.kind === 'tool')
    expect(toolStep?.tool).toBe('get_industry_metrics')
    expect(toolStep?.refs.length).toBeGreaterThan(0)
    expect(done.tokensUsed).toBeGreaterThan(0)
    expect(done.costMicros).toBeGreaterThan(0)
    expect(done.conclusion).toContain('证据引用')
    expect(done.steps.some((step) => step.refs.length > 0)).toBe(true)
  })

  it('调查反馈可写回', async () => {
    const items = await inv.listInvestigations({ limit: 1 })
    expect(await inv.setInvestigationFeedback(items[0].id, 'useful')).toBe(true)
    const updated = await inv.getInvestigation(items[0].id)
    expect(updated?.feedback).toBe('useful')
    expect(await inv.setInvestigationFeedback('missing', 'wrong')).toBe(false)
  })

  it('自动深挖只挑高分预警，且当天不重复入队', async () => {
    const db = await dbModule.getDb()
    const id = crypto.randomUUID()
    await db.execute({
      sql: `INSERT INTO alerts
              (id, trade_date, dedupe_key, severity, category, industry, title, summary, why_now,
               evidence_json, status, triggered_at)
            VALUES (?, ?, ?, 'critical', 'policy', ?, '政策测试预警', '摘要', '刚触发', ?, 'open', ?)`,
      args: [
        id,
        format.todayShanghai(),
        `test:${id}`,
        alertIndustry || '半导体',
        JSON.stringify([{ id: 'e1', label: '证据一' }, { id: 'e2', label: '证据二' }]),
        new Date().toISOString(),
      ],
    })

    const first = await inv.queueAutoInvestigations()
    expect(first.length).toBeGreaterThan(0)
    const all = await inv.listInvestigations({ limit: 20 })
    const created = all.find((item) => item.alertId === id)
    expect(created).toBeTruthy()
    expect(created?.triggerReason).toContain('自动深挖')

    const second = await inv.queueAutoInvestigations()
    expect(second).toHaveLength(0)
  })

  afterAll(async () => {
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
