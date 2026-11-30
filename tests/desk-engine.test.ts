import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

/**
 * 投研台必须能从现有日线确定性地产出行业聚合、判断与预警；
 * 重复刷新只更新快照，不重复堆预警。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-engine-test-'))
let demo: typeof import('../lib/cockpit/demo')
let engine: typeof import('../lib/desk/engine')
let repo: typeof import('../lib/desk/repo')
let dbModule: typeof import('../lib/db')

const failingFetch = (async () => new Response('', { status: 503 })) as typeof fetch

describe('desk deterministic engine', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    process.env.NEWS_DB_PATH = path.join(dir, 'desk.db')
    vi.resetModules()
    demo = await import('../lib/cockpit/demo')
    engine = await import('../lib/desk/engine')
    repo = await import('../lib/desk/repo')
    dbModule = await import('../lib/db')
    await demo.ensureCockpitDemoSeed()
  })

  it('从示例行情生成全部行业判断与市场判断', async () => {
    const result = await engine.refreshDesk({
      tradeDate: demo.DEMO_TRADE_DATE,
      fetchImpl: failingFetch,
    })
    expect(result.tradeDate).toBe(demo.DEMO_TRADE_DATE)
    expect(result.industries).toBe(4)
    expect(result.judgments).toBe(5)
    expect(result.isDemo).toBe(true)

    const snapshot = await repo.getDeskSnapshot(demo.DEMO_TRADE_DATE)
    expect(snapshot.market?.kind).toBe('market')
    expect(snapshot.industries).toHaveLength(4)
    expect(snapshot.industries.every((judgment) => judgment.industry !== '指数')).toBe(true)
    // 持仓相关行业置顶，其余行业按判断强度排列
    expect(snapshot.industries.slice(0, 2).every((judgment) => judgment.relation === 'holding')).toBe(true)
    expect(snapshot.industries.every((judgment) => judgment.relation != null)).toBe(true)
    expect(snapshot.market?.evidence.length).toBeGreaterThan(0)
    expect(snapshot.industries.every((judgment) => judgment.drivers.length > 0)).toBe(true)
    expect(snapshot.overseas).toEqual([])
    expect(snapshot.dataQuality.length).toBeGreaterThan(0)
  })

  it('重复刷新不重复堆预警，判断仍为同一天 5 条', async () => {
    const first = await repo.listAlerts({ limit: 100 })
    const result = await engine.refreshDesk({
      tradeDate: demo.DEMO_TRADE_DATE,
      fetchImpl: failingFetch,
    })
    expect(result.alerts).toBeGreaterThan(0)
    const second = await repo.listAlerts({ limit: 100 })
    expect(second.length).toBe(first.length)
    const snapshot = await repo.getDeskSnapshot(demo.DEMO_TRADE_DATE)
    expect(snapshot.industries).toHaveLength(4)

    const db = await dbModule.getDb()
    const rows = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM judgments WHERE trade_date = ? AND status = 'open'",
      args: [demo.DEMO_TRADE_DATE],
    })
    expect(Number(rows.rows[0]?.n)).toBe(5)
  })

  it('预警可确认，状态与台账可读', async () => {
    const alerts = await repo.listAlerts({ status: 'open', limit: 10 })
    expect(alerts.length).toBeGreaterThan(0)
    const acknowledged = await repo.acknowledgeAlert(alerts[0].id)
    expect(acknowledged?.status).toBe('acknowledged')

    const ledger = await repo.listJudgments({ limit: 10 })
    expect(ledger.total).toBe(5)
    expect(ledger.items.every((judgment) => judgment.tradeDate === demo.DEMO_TRADE_DATE)).toBe(true)
    expect(ledger.items.some((judgment) => judgment.kind === 'market')).toBe(true)

    const status = await repo.getDeskStatus()
    expect(status.hasSnapshot).toBe(true)
    expect(status.tradeDate).toBe(demo.DEMO_TRADE_DATE)
    expect(status.judgments).toBe(5)
    expect(status.isDemo).toBe(true)
  })

  it('驾驶舱未处理预警全量展示，计数一致，可一键全部已读', async () => {
    const db = await dbModule.getDb()
    const triggeredAt = new Date().toISOString()
    for (let i = 0; i < 8; i += 1) {
      await db.execute({
        sql: `INSERT INTO alerts
                (id, trade_date, dedupe_key, severity, category, title, summary, why_now, evidence_json, status, triggered_at, is_demo)
              VALUES (?, ?, ?, 'watch', 'test', ?, '摘要', '原因', '[]', 'open', ?, 1)`,
        args: [`test-alert-${i}`, demo.DEMO_TRADE_DATE, `test-dedupe-${i}`, `测试预警 ${i}`, triggeredAt],
      })
    }
    const before = await repo.getDeskStatus()
    expect(before.openAlerts).toBeGreaterThan(6)

    // 正文和角标计数必须同时覆盖全部未处理预警，不能只取前 6 条
    const snapshot = await repo.getDeskSnapshot()
    expect(snapshot.alerts).toHaveLength(before.openAlerts)

    expect(await repo.acknowledgeAllOpenAlerts()).toBe(before.openAlerts)
    expect((await repo.getDeskStatus()).openAlerts).toBe(0)
    expect((await repo.getDeskSnapshot()).alerts).toEqual([])
  })

  afterAll(async () => {
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
