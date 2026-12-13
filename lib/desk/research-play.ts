/**
 * 研究任务（Playbook）：计划由代码确定性生成，确认后才入库并复用深挖引擎执行。
 * 计划阶段不调用模型；执行阶段的问题清单、数据来源与预算都与确认时看到的一致。
 */
import crypto from 'crypto'
import { getDb } from '../db'
import { normalizeCode } from '../cockpit/codes'
import { dateShanghai } from '../cockpit/format'
import { getInvestigation, listInvestigations, MANUAL_BUDGET } from './investigation'
import type { InvestigationView, ResearchPlayPlan, ResearchPlayTemplate } from './types'

export const RESEARCH_PLAY_TEMPLATES: ResearchPlayTemplate[] = ['symbol_track', 'industry_event']

export const RESEARCH_PLAY_LABELS: Record<ResearchPlayTemplate, string> = {
  symbol_track: '个股季度跟踪',
  industry_event: '行业事件追踪',
}

const MAX_FOCUS = 120
const MAX_INDUSTRY = 40
const MAX_CODE = 20

export interface ResearchPlayInput {
  template?: unknown
  code?: unknown
  industry?: unknown
  focus?: unknown
}

function str(value: unknown): string {
  return value == null ? '' : String(value).trim()
}

function parseTemplate(value: unknown): ResearchPlayTemplate {
  const template = str(value)
  if (!RESEARCH_PLAY_TEMPLATES.includes(template as ResearchPlayTemplate)) {
    throw new Error('研究模板无效；可选：个股季度跟踪、行业事件追踪')
  }
  return template as ResearchPlayTemplate
}

function parseFocus(value: unknown): string | undefined {
  const focus = str(value)
  if (focus.length > MAX_FOCUS) throw new Error(`补充关注最多 ${MAX_FOCUS} 字`)
  return focus || undefined
}

function estimate(): ResearchPlayPlan['estimate'] {
  const maxTurns = MANUAL_BUDGET.maxSteps
  const timeoutSeconds = Math.round(MANUAL_BUDGET.timeoutMs / 1000)
  return {
    maxTurns,
    timeoutSeconds,
    note: `计划阶段不调用模型；执行时最多 ${maxTurns} 轮工具调用、${timeoutSeconds} 秒，超出预算用已有证据收口。`,
  }
}

/** 生成计划只读库校验标的与行业，不写入任何行；确认接口会重新生成一次再入库。 */
export async function buildResearchPlan(input: ResearchPlayInput): Promise<ResearchPlayPlan> {
  const template = parseTemplate(input.template)
  const focus = parseFocus(input.focus)
  const db = await getDb()

  if (template === 'symbol_track') {
    const rawCode = str(input.code)
    if (!rawCode) throw new Error('个股跟踪需要股票代码')
    if (rawCode.length > MAX_CODE) throw new Error('股票代码无效')
    const code = normalizeCode(rawCode)
    if (!code) throw new Error('股票代码格式无效，例如 600519 或 600519.SH')
    const found = await db.execute({
      sql: 'SELECT code, name, industry_l1 FROM symbols WHERE code = ?',
      args: [code],
    })
    const row = found.rows[0]
    if (!row) throw new Error(`未收录「${rawCode}」，请先确认股票代码`)
    const name = String(row.name || code)
    const industry = String(row.industry_l1 || '').trim()
    const questions = [
      '最近一个季度的经营与指引有哪些已确认变化？（公告、研报与新闻）',
      '过去 20 个交易日的价格与成交处于什么位置？',
      industry ? `${industry}的相对强弱与资金方向如何？` : '所属行业的相对强弱与资金方向如何？',
      '有哪些反方证据、预期差与数据缺口？',
      '结论是什么？需要跟踪哪些验证条件与失效信号？',
    ]
    if (focus) questions.push(`补充关注：${focus}`)
    return {
      template,
      title: `${name}（${code}）季度跟踪`,
      symbolCode: code,
      ...(industry ? { industry } : {}),
      ...(focus ? { focus } : {}),
      questions,
      sources: [
        '公告与研报文档（近 30 天）',
        '关联新闻与情绪（近 30 天）',
        '日线行情（近 20 个交易日）',
        industry ? `行业聚合：${industry}` : '行业聚合与外盘行情',
        '反方证据核查',
      ],
      estimate: estimate(),
    }
  }

  const industry = str(input.industry)
  if (!industry) throw new Error('行业事件追踪需要行业名称')
  if (industry.length > MAX_INDUSTRY) throw new Error(`行业名称最多 ${MAX_INDUSTRY} 字`)
  const found = await db.execute({
    sql: `SELECT
            (SELECT COUNT(*) FROM symbols WHERE industry_l1 = ?) AS symbols,
            (SELECT COUNT(*) FROM industry_daily WHERE industry = ? AND trade_date >= date('now', '-60 days')) AS daily`,
    args: [industry, industry],
  })
  const counts = found.rows[0]
  if (!counts || (Number(counts.symbols) === 0 && Number(counts.daily) === 0)) {
    throw new Error(`没有「${industry}」的行业数据，请先在行业页确认名称`)
  }
  const questions = [
    '事件的已确认事实与时间线是什么？',
    `${industry}近 5 个交易日的广度、动量与成交额如何？`,
    '产业链上哪些环节与标的可能受影响？',
    '有哪些反方证据、预期差与数据缺口？',
    '结论是什么？需要跟踪哪些验证条件与失效信号？',
  ]
  if (focus) questions.push(`补充关注：${focus}`)
  return {
    template,
    title: `${industry}事件追踪`,
    industry,
    ...(focus ? { focus } : {}),
    questions,
    sources: [
      '公告与政策文档（近 30 天）',
      `${industry}行业聚合（近 5 个交易日）`,
      '外盘行情与相关标的',
      '反方证据核查',
    ],
    estimate: estimate(),
  }
}

/**
 * 确认计划并入库。去重键把同一天同一目标同一关注点合并成一条，
 * 失败的旧任务允许确认时重新排队（步骤保留，执行会从断点续跑）。
 */
export async function createResearchPlay(
  input: ResearchPlayInput,
  now: Date = new Date(),
): Promise<{ plan: ResearchPlayPlan; investigation: InvestigationView; created: boolean }> {
  const plan = await buildResearchPlan(input)
  const db = await getDb()
  const createdAt = now.toISOString()
  const target = plan.symbolCode || plan.industry || ''
  const focusKey = crypto.createHash('sha1').update(plan.focus || '').digest('hex').slice(0, 8)
  const dedupeKey = `play:${plan.template}:${target}:${dateShanghai(createdAt)}:${focusKey}`
  const triggerReason = `研究任务：${RESEARCH_PLAY_LABELS[plan.template]}`
  const question = plan.focus ? `${plan.title}：${plan.focus}` : plan.title
  const id = crypto.randomUUID()

  const inserted = await db.execute({
    sql: `INSERT INTO desk_investigations
            (id, alert_id, judgment_id, lane, status, trigger_reason, question, budget_json,
             dedupe_key, created_at, symbol_code, industry, plan_json, approved_at)
          VALUES (?, NULL, NULL, 'interactive', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(dedupe_key) DO NOTHING`,
    args: [
      id, triggerReason, question, JSON.stringify(MANUAL_BUDGET), dedupeKey, createdAt,
      plan.symbolCode ?? null, plan.industry ?? null, JSON.stringify(plan), createdAt,
    ],
  })
  if (Number(inserted.rowsAffected) > 0) {
    return { plan, investigation: (await getInvestigation(id)) as InvestigationView, created: true }
  }

  const existing = await db.execute({
    sql: 'SELECT id, status FROM desk_investigations WHERE dedupe_key = ?',
    args: [dedupeKey],
  })
  const row = existing.rows[0]
  if (!row) throw new Error('研究任务入队失败')
  const existingId = String(row.id)
  if (String(row.status) === 'failed') {
    await db.execute({
      sql: `UPDATE desk_investigations SET status = 'queued', progress = 0, error_message = NULL,
            started_at = NULL, finished_at = NULL, heartbeat_at = NULL
          WHERE id = ? AND status = 'failed'`,
      args: [existingId],
    })
  }
  return {
    plan,
    investigation: (await getInvestigation(existingId)) as InvestigationView,
    created: String(row.status) === 'failed',
  }
}

export async function listResearchPlays(limit = 20): Promise<InvestigationView[]> {
  return listInvestigations({ plannedOnly: true, limit })
}
