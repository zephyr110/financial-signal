import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

/**
 * 总览聚合：没有实验时返回 setupRequired 而不是 404；默认创建只锁服务端协议；
 * 暂停后总览直接给 resume，不依赖前端猜状态。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-summary-test-'))
const NOW = '2026-06-01T00:00:00.000Z'

let db: any
let summaryMod: typeof import('../lib/paper/summary')
let lifecycle: typeof import('../lib/paper/experiment')

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = path.join(dir, 'summary.db')
  vi.resetModules()
  const dbMod = await import('../lib/db')
  db = await dbMod.getDb()
  summaryMod = await import('../lib/paper/summary')
  lifecycle = await import('../lib/paper/experiment')
})

afterAll(async () => {
  await db.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('模拟盘总览', () => {
  it('没有实验时返回 setupRequired 与创建引导', async () => {
    const summary = await summaryMod.buildPaperSummary({ now: NOW })
    expect(summary.setupRequired).toBe(true)
    expect(summary.experiment).toBeNull()
    expect(summary.today.action).toBe('setup')
    expect(summary.accounts).toEqual([])
    expect(summary.generatedAt).toBe(NOW)
  })

  it('默认创建锁定服务端协议，默认资金与基准符合规格', async () => {
    const created = await lifecycle.createDefaultPaperExperiment({ now: NOW })
    expect(created.experiment.status).toBe('active')
    expect(created.experiment.benchmarkCode).toBe('000001.SH')
    expect(created.experiment.initialCashCents).toBe(20_000_000)
    expect(created.experiment.protocolVersion).toBe('v1')
    expect(created.accounts.map((a) => a.kind).sort()).toEqual(['shadow', 'user'])

    const protocol = JSON.parse(created.experiment.protocolJson)
    expect(protocol.version).toBe('paper-protocol-v2')
    expect(protocol.benchmark).toEqual({ code: '000001.SH', basis: 'price_index', note: '价格指数，不含股息' })
    expect(protocol.riskTier).toBe('standard')
    expect(protocol.rules.noRealOrders).toBe(true)

    const config = JSON.parse(created.experiment.configJson)
    expect(config.plannedTradingDays).toBe(250)
    expect(config.benchmarkBasis).toBe('price_index')
    expect(config.riskTier).toBe('standard')

    const auths = await db.execute({
      sql: 'SELECT risk_tier, revoked_at FROM paper_authorizations WHERE experiment_id = ?',
      args: [created.experiment.id],
    })
    expect(auths.rows).toHaveLength(1)
    expect(auths.rows[0].risk_tier).toBe('standard')
    expect(auths.rows[0].revoked_at).toBeNull()
    expect(config.createdVia).toBe('api')
    expect(config.plannedEndDate > '2026-06-01').toBe(true)
  })

  it('已有未结束实验时拒绝再建，避免两个 active', async () => {
    await expect(lifecycle.createDefaultPaperExperiment({ now: NOW }))
      .rejects.toMatchObject({ code: 'INVALID_STATE' })
  })

  it('初始资金与基准代码做边界校验', async () => {
    await expect(lifecycle.createDefaultPaperExperiment({ initialCashCents: 999 }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(lifecycle.createDefaultPaperExperiment({ initialCashCents: 20_000_000.5 }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(lifecycle.createDefaultPaperExperiment({ benchmarkCode: 'not a code' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('有实验时总览返回账户与待办；暂停后直接给恢复动作', async () => {
    const active = await summaryMod.buildPaperSummary()
    expect(active.setupRequired).toBe(false)
    expect(active.experiment?.benchmarkCode).toBe('000001.SH')
    expect(active.accounts).toHaveLength(2)
    expect(active.today.headline.length).toBeGreaterThan(0)
    expect(active.today.todos.length).toBeGreaterThan(0)

    const experiment = active.experiment!
    await lifecycle.pausePaperExperiment({ experimentId: experiment.id, reason: '数据源核验中' })
    const paused = await summaryMod.buildPaperSummary()
    expect(paused.today.action).toBe('resume')
    expect(paused.experiment?.status).toBe('paused')
    expect(paused.accounts.map((a) => a.status)).toEqual(['paused', 'paused'])
  })

  it('政策带分账时总览给出核心/卫星口径', async () => {
    const summary = await summaryMod.buildPaperSummary()
    expect(summary.latestPolicyVersion).toBe('paper-v3')
    // 空仓全现金：卫星占用 0，核心现金 = 全部净值，额度 = 30%
    expect(summary.sleeve).toEqual({
      satelliteCapBp: 3_000,
      singleStockCapBp: 600,
      industryCapBp: 1_200,
      satelliteUsedBp: 0,
      satelliteCapCents: 6_000_000,
      satelliteUsedCents: 0,
      coreCashCents: 20_000_000,
      overBp: 0,
    })
  })
})

describe('持仓取价口径', () => {
  const today = '2026-06-01'
  const yesterday = '2026-05-29'
  const at = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+08:00`).toISOString()

  it('盘中快照晚于日线时覆盖，并把日期换成快照交易日', () => {
    const mark = summaryMod.resolvePaperMark({
      // 盘前入库的日线快照早于盘中报价，快照应胜出
      bar: { priceCents: 1000, tradeDate: today, fetchedAt: at(today, '08:00') },
      quote: { priceCents: 1100, tradeTime: at(today, '09:35') },
      today,
      live: true,
    })
    // 带行情时间，界面才能标注“行情 HH:MM”而不是只给日期
    expect(mark).toEqual({ priceCents: 1100, priceDate: today, priceAt: at(today, '09:35') })
  })

  it('收盘后入库的官方价不被同日更早的快照顶掉', () => {
    const mark = summaryMod.resolvePaperMark({
      bar: { priceCents: 1000, tradeDate: today, fetchedAt: at(today, '15:05') },
      quote: { priceCents: 1100, tradeTime: at(today, '14:59') },
      today,
      live: true,
    })
    expect(mark).toEqual({ priceCents: 1000, priceDate: today })
  })

  it('live=false 时忽略快照，始终用日线收盘价', () => {
    const mark = summaryMod.resolvePaperMark({
      bar: { priceCents: 1000, tradeDate: yesterday, fetchedAt: at(yesterday, '15:05') },
      quote: { priceCents: 1100, tradeTime: at(today, '09:35') },
      today,
      live: false,
    })
    expect(mark).toEqual({ priceCents: 1000, priceDate: yesterday })
  })

  it('没有日线时只接受当天快照，隔日快照不当作最新价', () => {
    expect(summaryMod.resolvePaperMark({
      bar: null,
      quote: { priceCents: 1100, tradeTime: at(today, '10:30') },
      today,
      live: true,
    })).toEqual({ priceCents: 1100, priceDate: today, priceAt: at(today, '10:30') })

    expect(summaryMod.resolvePaperMark({
      bar: null,
      quote: { priceCents: 1100, tradeTime: at(yesterday, '15:00') },
      today,
      live: true,
    })).toBeNull()
  })

  it('更早交易日的快照不覆盖今天的日线', () => {
    const mark = summaryMod.resolvePaperMark({
      bar: { priceCents: 1000, tradeDate: today, fetchedAt: at(today, '11:30') },
      quote: { priceCents: 1100, tradeTime: at(yesterday, '15:00') },
      today,
      live: true,
    })
    expect(mark).toEqual({ priceCents: 1000, priceDate: today })
  })
})
