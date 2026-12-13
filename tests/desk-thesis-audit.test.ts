import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

/**
 * 论点巡检服务：只产出建议、不改论点；证据不足不调模型；12h 复用但编辑后失效；
 * 采纳走 propose→confirm，已应用幂等，论点被编辑后拒绝覆盖。
 */

const llm = vi.hoisted(() => ({
  chatCompletion: vi.fn(),
  getEffectiveLlmConfig: vi.fn(),
}))

vi.mock('../lib/llm/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/llm/client')>()
  return { ...actual, chatCompletion: llm.chatCompletion }
})
vi.mock('../lib/llm/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/llm/config')>()
  return { ...actual, getEffectiveLlmConfig: llm.getEffectiveLlmConfig }
})

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thesis-audit-test-'))
const NOW = new Date('2026-12-13T02:00:00.000Z')
const THESIS_ID = 'thesis-audit-real-1'
const UPDATED_AT = '2026-12-10T02:00:00.000Z'

let dbModule: typeof import('../lib/db')
let audit: typeof import('../lib/desk/thesis-audit')
let applyModule: typeof import('../lib/desk/thesis-audit-apply')

async function clearAll() {
  const db = await dbModule.getDb()
  for (const table of [
    'thesis_audit', 'thesis_evidence', 'theses', 'analysis_result', 'news_archive',
    'market_bars', 'alerts', 'agent_action', 'notifications', 'llm_usage',
  ]) {
    await db.execute(`DELETE FROM ${table}`)
  }
}

async function seedThesis(): Promise<void> {
  const db = await dbModule.getDb()
  await db.execute({
    sql: `INSERT INTO theses
            (id, code, title, claim, horizon, status, confidence, invalidation_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      THESIS_ID, '600519.SH', '高端白酒需求修复', '批价企稳后真实需求回升', '未来两个季度',
      'active', '中', JSON.stringify(['批价跌破 800 元']), UPDATED_AT, UPDATED_AT,
    ],
  })
  await db.execute({
    sql: `INSERT INTO thesis_evidence
            (thesis_id, direction, summary, source_document_id, observed_at, created_at)
          VALUES (?, 'support', ?, NULL, ?, ?)`,
    args: [THESIS_ID, '批价连续两周企稳', '2026-12-01T00:00:00.000Z', UPDATED_AT],
  })
  await db.execute({
    sql: `INSERT INTO news_archive (source, source_id, title, content, published_at, fetched_at, docurl)
          VALUES ('test', 'news-1', ?, ?, ?, ?, 'https://example.com/news-1')`,
    args: [
      '600519.SH 渠道库存上升',
      '600519.SH 渠道库存周环比上升，批价承压。',
      '2026-12-13T01:00:00.000Z',
      '2026-12-13T01:10:00.000Z',
    ],
  })
  await db.execute({
    sql: `INSERT INTO analysis_result
            (news_id, signal_score, category, impact_level, industries, companies, sentiment, summary, analyzed_at)
          VALUES ((SELECT id FROM news_archive WHERE source_id = 'news-1'), 4, '公司', 'significant',
                  ?, ?, 'negative', ?, ?)`,
    args: [
      JSON.stringify(['白酒']), JSON.stringify(['600519.SH']),
      '渠道库存上升，批价承压。', '2026-12-13T01:11:00.000Z',
    ],
  })
  for (const [date, close] of [['2026-12-11', 100], ['2026-12-12', 110]] as const) {
    await db.execute({
      sql: `INSERT INTO market_bars (code, trade_date, close, adjust_type, source_id, fetched_at)
            VALUES ('600519.SH', ?, ?, 'raw', 'test', ?)`,
      args: [date, close, '2026-12-13T01:00:00.000Z'],
    })
  }
}

function auditOutput(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    verdict: 'weakened',
    summary: '批价走弱且新闻显示渠道库存上升，论点依据减弱。',
    evidence: [
      { ref: 'E1', note: '旧证据仍支持需求修复。' },
      { ref: 'E2', note: '渠道库存上升形成反证。' },
    ],
    suggested: { status: 'weakened', confidence: '低', reason: '渠道数据与需求修复的假设不一致。' },
    ...overrides,
  })
}

describe('论点巡检服务', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    process.env.NEWS_DB_PATH = path.join(dir, 'thesis-audit.db')
    vi.resetModules()
    dbModule = await import('../lib/db')
    audit = await import('../lib/desk/thesis-audit')
    applyModule = await import('../lib/desk/thesis-audit-apply')
    await dbModule.getDb()
  })

  beforeEach(async () => {
    llm.chatCompletion.mockReset()
    llm.getEffectiveLlmConfig.mockReset()
    llm.getEffectiveLlmConfig.mockResolvedValue({ apiKey: 'test-key' })
    llm.chatCompletion.mockResolvedValue({
      content: auditOutput(),
      usage: { prompt_tokens: 120, completion_tokens: 60 },
      model: 'test-model',
    })
    await clearAll()
    await seedThesis()
  })

  it('未配置模型时整体跳过，不生成巡检也不调用模型', async () => {
    llm.getEffectiveLlmConfig.mockResolvedValueOnce({ apiKey: '' })
    const result = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    expect(result.noLlm).toBe(true)
    expect(result.audits).toHaveLength(0)
    expect(llm.chatCompletion).not.toHaveBeenCalled()
    expect(await audit.listThesisAudits()).toHaveLength(0)
  })

  it('生成走弱建议，但不改动论点本身', async () => {
    const result = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    expect(result.audits).toHaveLength(1)
    const view = result.audits[0]
    expect(view.verdict).toBe('weakened')
    expect(view.model).toBe('test-model')
    expect(view.suggestedPatch).toEqual({
      status: 'weakened', confidence: '低', reason: '渠道数据与需求修复的假设不一致。',
    })
    // 只保留模型引用到的证据，且按编号对应到证据包。
    expect(view.evidence.map((item) => item.ref)).toEqual(['E1', 'E2'])
    expect(view.evidence[1].kind).toBe('news')
    expect(view.evidence[1].url).toBe('https://example.com/news-1')

    const db = await dbModule.getDb()
    const thesis = await db.execute({
      sql: 'SELECT status, confidence, last_reviewed_at FROM theses WHERE id = ?',
      args: [THESIS_ID],
    })
    expect(thesis.rows[0].status).toBe('active')
    expect(thesis.rows[0].confidence).toBe('中')
    expect(thesis.rows[0].last_reviewed_at).toBe(NOW.toISOString())
  })

  it('12 小时内复用上次巡检；论点被编辑后重新巡检', async () => {
    const first = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    const second = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    expect(first.audits).toHaveLength(1)
    expect(second.audits).toHaveLength(0)
    expect(second.reused.map((item) => item.id)).toEqual([first.audits[0].id])
    expect(llm.chatCompletion).toHaveBeenCalledTimes(1)

    const db = await dbModule.getDb()
    const editedAt = new Date(NOW.getTime() + 3600_000).toISOString()
    await db.execute({ sql: 'UPDATE theses SET updated_at = ? WHERE id = ?', args: [editedAt, THESIS_ID] })
    const third = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    expect(third.reused).toHaveLength(0)
    expect(third.audits).toHaveLength(1)
    expect(llm.chatCompletion).toHaveBeenCalledTimes(2)
    expect(third.audits[0].thesisUpdatedAt).toBe(editedAt)
  })

  it('反证不足两条或缺少独立反证时降级为证据不足', async () => {
    llm.chatCompletion.mockResolvedValue({
      content: auditOutput({
        evidence: [{ ref: 'E1', note: '只有旧证据。' }],
      }),
      usage: { prompt_tokens: 80, completion_tokens: 20 },
      model: 'test-model',
    })
    const result = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    expect(result.audits[0].verdict).toBe('insufficient')
    expect(result.audits[0].suggestedPatch).toBeNull()
    expect(result.audits[0].summary).toContain('反证不足')
  })

  it('证据少于两条时直接给出证据不足，不调用模型', async () => {
    const db = await dbModule.getDb()
    await db.execute('DELETE FROM thesis_evidence')
    await db.execute('DELETE FROM analysis_result')
    await db.execute('DELETE FROM news_archive')
    await db.execute('DELETE FROM market_bars')
    const result = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    expect(result.audits).toHaveLength(1)
    expect(result.audits[0].verdict).toBe('insufficient')
    expect(result.audits[0].model).toBeUndefined()
    expect(llm.chatCompletion).not.toHaveBeenCalled()
  })

  it('采纳建议走确认链路并更新论点，重复采纳保持幂等', async () => {
    const result = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    const auditId = result.audits[0].id

    const applied = await applyModule.applyThesisAudit(auditId, null)
    expect(applied.alreadyApplied).toBe(false)
    expect(applied.action?.status).toBe('confirmed')

    const db = await dbModule.getDb()
    const thesis = await db.execute({
      sql: 'SELECT status, confidence FROM theses WHERE id = ?',
      args: [THESIS_ID],
    })
    expect(thesis.rows[0].status).toBe('weakened')
    expect(thesis.rows[0].confidence).toBe('低')

    const listed = await audit.listThesisAudits()
    expect(listed[0].appliedAt).toBeTruthy()

    const again = await applyModule.applyThesisAudit(auditId, null)
    expect(again.alreadyApplied).toBe(true)
  })

  it('论点在巡检后被编辑则拒绝采纳，且不产生待确认动作', async () => {
    const result = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    const db = await dbModule.getDb()
    await db.execute({
      sql: 'UPDATE theses SET title = ?, updated_at = ? WHERE id = ?',
      args: ['渠道库存拐点', new Date(NOW.getTime() + 60_000).toISOString(), THESIS_ID],
    })
    // listThesisAudits 的 stale 标记与采纳入口必须一致。
    const listed = await audit.listThesisAudits()
    expect(listed[0].stale).toBe(true)
    await expect(applyModule.applyThesisAudit(result.audits[0].id, null)).rejects.toThrow(/过期/)
    const actions = await db.execute('SELECT id FROM agent_action')
    expect(actions.rows).toHaveLength(0)
  })

  it('忽略后不再出现在巡检列表，重复忽略返回 false', async () => {
    const result = await audit.runThesisAudits({ thesisIds: [THESIS_ID], now: NOW })
    expect(await audit.dismissThesisAudit(result.audits[0].id, NOW)).toBe(true)
    expect(await audit.listThesisAudits()).toHaveLength(0)
    expect(await audit.dismissThesisAudit(result.audits[0].id, NOW)).toBe(false)
  })

  it('示例论点不参与巡检', async () => {
    const db = await dbModule.getDb()
    await db.execute({
      sql: `INSERT INTO theses
              (id, code, title, claim, horizon, status, confidence, invalidation_json, created_at, updated_at)
            VALUES ('thesis-demo-1', '000001.SZ', '示例', '示例', '一个月', 'active', '中', '[]', ?, ?)`,
      args: [UPDATED_AT, UPDATED_AT],
    })
    const result = await audit.runThesisAudits({ thesisIds: ['thesis-demo-1'], now: NOW })
    expect(result.audits).toHaveLength(0)
    expect(result.skipped[0].reason).toContain('示例')
  })
})
