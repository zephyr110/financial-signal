import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

/**
 * 研究值守：规则校验、账号作用域、三种触发的确定性扫描、命中去重与提醒冷却。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'research-watch-test-'))
const NOW = new Date('2026-12-13T02:00:00.000Z')

let dbModule: typeof import('../lib/db')
let watchModule: typeof import('../lib/desk/research-watch')

async function clearAll() {
  const db = await dbModule.getDb()
  for (const table of [
    'research_watch_hit', 'research_watch', 'analysis_result', 'news_archive',
    'market_bars', 'alerts', 'notifications',
  ]) {
    await db.execute(`DELETE FROM ${table}`)
  }
}

async function seedNews(options: {
  sourceId: string
  title: string
  content: string
  publishedAt: string
}): Promise<void> {
  const db = await dbModule.getDb()
  await db.execute({
    sql: `INSERT INTO news_archive (source, source_id, title, content, published_at, fetched_at, docurl)
          VALUES ('test', ?, ?, ?, ?, ?, ?)`,
    args: [
      options.sourceId, options.title, options.content, options.publishedAt,
      options.publishedAt, `https://example.com/${options.sourceId}`,
    ],
  })
  await db.execute({
    sql: `INSERT INTO analysis_result
            (news_id, signal_score, category, impact_level, industries, companies, sentiment, summary, analyzed_at)
          VALUES ((SELECT id FROM news_archive WHERE source_id = ?), 4, '公司', 'significant', ?, ?, 'negative', ?, ?)`,
    args: [
      options.sourceId, JSON.stringify(['白酒']), JSON.stringify(['600519.SH']),
      options.title, options.publishedAt,
    ],
  })
}

async function seedBars(code: string, [prev, latest]: [number, number]): Promise<void> {
  const db = await dbModule.getDb()
  for (const [date, close] of [['2026-12-11', prev], ['2026-12-12', latest]] as const) {
    await db.execute({
      sql: `INSERT INTO market_bars (code, trade_date, close, adjust_type, source_id, fetched_at)
            VALUES (?, ?, ?, 'raw', 'test', ?)`,
      args: [code, date, close, NOW.toISOString()],
    })
  }
}

async function seedAlert(options: {
  id: string
  code: string
  title: string
  triggeredAt: string
  isDemo?: boolean
}): Promise<void> {
  const db = await dbModule.getDb()
  await db.execute({
    sql: `INSERT INTO alerts
            (id, trade_date, dedupe_key, severity, category, industry, symbol_code,
             title, summary, why_now, evidence_json, triggered_at, is_demo)
          VALUES (?, '2026-12-13', ?, 'important', '事件', '白酒', ?, ?, ?, '测试触发', '[]', ?, ?)`,
    args: [
      options.id, `dedupe-${options.id}`, options.code, options.title,
      `${options.title}摘要`, options.triggeredAt, options.isDemo ? 1 : 0,
    ],
  })
}

describe('研究值守服务', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    process.env.NEWS_DB_PATH = path.join(dir, 'research-watch.db')
    vi.resetModules()
    dbModule = await import('../lib/db')
    watchModule = await import('../lib/desk/research-watch')
    await dbModule.getDb()
  })

  beforeEach(clearAll)

  it('新闻规则必须有关键词；价格规则必须有代码', async () => {
    await expect(watchModule.createResearchWatch({
      name: '空规则', triggerType: 'news', keywords: [],
    }, 1, NOW)).rejects.toThrow()
    await expect(watchModule.createResearchWatch({
      name: '价格规则', triggerType: 'price', thresholdPct: 5, codes: [],
    }, 1, NOW)).rejects.toThrow()
    const ok = await watchModule.createResearchWatch({
      name: '价格规则', triggerType: 'price', thresholdPct: 5, codes: ['600519.SH'],
    }, 1, NOW)
    expect(ok.thresholdPct).toBe(5)
    expect(ok.enabled).toBe(true)
  })

  it('账号作用域：自己的规则与遗留全局规则可见，别人的不可见', async () => {
    const mine = await watchModule.createResearchWatch({
      name: '我的', triggerType: 'news', keywords: ['库存'],
    }, 1, NOW)
    const global = await watchModule.createResearchWatch({
      name: '全局', triggerType: 'news', keywords: ['政策'],
    }, null, NOW)
    const other = await watchModule.createResearchWatch({
      name: '别人的', triggerType: 'news', keywords: ['汇率'],
    }, 2, NOW)

    const listMine = await watchModule.listResearchWatches({ userId: 1, includeHits: false })
    expect(listMine.map((item) => item.id).sort()).toEqual([mine.id, global.id].sort())
    const listOther = await watchModule.listResearchWatches({ userId: 2, includeHits: false })
    expect(listOther.map((item) => item.id).sort()).toEqual([global.id, other.id].sort())
    const listLegacy = await watchModule.listResearchWatches({ userId: null, includeHits: false })
    expect(listLegacy.map((item) => item.id)).toEqual([global.id])

    expect(await watchModule.getResearchWatch(mine.id, 2)).toBeNull()
  })

  it('新闻扫描：命中一次后去重，且工具扫描不发通知', async () => {
    await seedNews({
      sourceId: 'news-1',
      title: '600519.SH 渠道库存上升',
      content: '渠道库存周环比上升，批价承压。',
      publishedAt: new Date(NOW.getTime() - 3600_000).toISOString(),
    })
    const watch = await watchModule.createResearchWatch({
      name: '渠道库存', triggerType: 'news', keywords: ['库存'], codes: ['600519.SH'],
    }, 1, NOW)

    const first = await watchModule.scanResearchWatches({ userId: 1, notify: false, now: NOW })
    expect(first.scanned).toBe(1)
    expect(first.hits).toHaveLength(1)
    expect(first.hits[0].watchId).toBe(watch.id)
    expect(first.hits[0].title).toContain('渠道库存上升')
    expect(first.hits[0].notifiedAt).toBeUndefined()
    expect(first.notified).toBe(0)

    const second = await watchModule.scanResearchWatches({
      userId: 1, notify: false, now: new Date(NOW.getTime() + 60_000),
    })
    expect(second.hits).toHaveLength(0)

    const db = await dbModule.getDb()
    const notifications = await db.execute('SELECT id FROM notifications')
    expect(notifications.rows).toHaveLength(0)
    const listed = await watchModule.listResearchWatches({ userId: 1 })
    expect(listed[0].recentHits).toHaveLength(1)
    expect(listed[0].lastHitAt).toBeTruthy()
  })

  it('提醒受冷却约束：首条通知后第二条命中不再提醒', async () => {
    await seedNews({
      sourceId: 'news-1',
      title: '白酒库存上升',
      content: '渠道库存上升。',
      publishedAt: new Date(NOW.getTime() - 3600_000).toISOString(),
    })
    await watchModule.createResearchWatch({
      name: '库存', triggerType: 'news', keywords: ['库存'], cooldownMinutes: 720,
    }, 1, NOW)

    const first = await watchModule.scanResearchWatches({ userId: 1, notify: true, now: NOW })
    expect(first.hits).toHaveLength(1)
    expect(first.notified).toBe(1)

    await seedNews({
      sourceId: 'news-2',
      title: '库存继续上升',
      content: '渠道库存再次上升。',
      publishedAt: new Date(NOW.getTime() + 60_000).toISOString(),
    })
    const second = await watchModule.scanResearchWatches({
      userId: 1, notify: true, now: new Date(NOW.getTime() + 120_000),
    })
    expect(second.hits).toHaveLength(1)
    expect(second.notified).toBe(0)

    const db = await dbModule.getDb()
    const notifications = await db.execute("SELECT id FROM notifications WHERE kind = 'research_watch'")
    expect(notifications.rows).toHaveLength(1)
  })

  it('价格扫描按单日涨跌幅触发，同一天不重复命中', async () => {
    await seedBars('600519.SH', [100, 106])
    await watchModule.createResearchWatch({
      name: '大涨', triggerType: 'price', codes: ['600519.SH'], thresholdPct: 5,
    }, 1, NOW)

    const first = await watchModule.scanResearchWatches({ userId: 1, notify: false, now: NOW })
    expect(first.hits).toHaveLength(1)
    expect(first.hits[0].triggerKind).toBe('price')
    expect(first.hits[0].title).toContain('上涨 6.00%')

    const second = await watchModule.scanResearchWatches({ userId: 1, notify: false, now: NOW })
    expect(second.hits).toHaveLength(0)
  })

  it('低于阈值的价格波动不命中', async () => {
    await seedBars('600519.SH', [100, 102])
    await watchModule.createResearchWatch({
      name: '大涨', triggerType: 'price', codes: ['600519.SH'], thresholdPct: 5,
    }, 1, NOW)
    const result = await watchModule.scanResearchWatches({ userId: 1, notify: false, now: NOW })
    expect(result.hits).toHaveLength(0)
  })

  it('预警扫描忽略示例预警', async () => {
    await seedAlert({
      id: 'alert-real', code: '600519.SH', title: '批价跌破关键位',
      triggeredAt: new Date(NOW.getTime() - 1800_000).toISOString(),
    })
    await seedAlert({
      id: 'alert-demo', code: '600519.SH', title: '示例预警',
      triggeredAt: new Date(NOW.getTime() - 1800_000).toISOString(), isDemo: true,
    })
    await watchModule.createResearchWatch({
      name: '预警', triggerType: 'alert', codes: ['600519.SH'],
    }, 1, NOW)

    const result = await watchModule.scanResearchWatches({ userId: 1, notify: false, now: NOW })
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0].title).toContain('批价跌破关键位')
  })

  it('停用的规则不扫描；跨账号扫描只覆盖启用规则', async () => {
    const mine = await watchModule.createResearchWatch({
      name: '我的', triggerType: 'news', keywords: ['库存'],
    }, 1, NOW)
    await watchModule.updateResearchWatch(mine.id, { enabled: false }, 1, NOW)

    const userScan = await watchModule.scanResearchWatches({ userId: 1, notify: false, now: NOW })
    expect(userScan.scanned).toBe(0)
    expect(userScan.skipped[0].reason).toContain('停用')

    const other = await watchModule.createResearchWatch({
      name: '别人的', triggerType: 'news', keywords: ['汇率'],
    }, 2, NOW)
    // 跨账号分支只查启用规则：停用规则直接不在候选集里，也不产生 skipped 记录。
    const allScan = await watchModule.scanResearchWatches({ allUsers: true, notify: false, now: NOW })
    expect(allScan.scanned).toBe(1)
    expect(allScan.skipped).toHaveLength(0)

    // 别人的规则不能被当前账号启停。
    expect(await watchModule.updateResearchWatch(other.id, { enabled: false }, 1, NOW)).toBeNull()
  })

  it('删除规则时一并删除命中记录', async () => {
    await seedNews({
      sourceId: 'news-1',
      title: '库存上升',
      content: '渠道库存上升。',
      publishedAt: new Date(NOW.getTime() - 3600_000).toISOString(),
    })
    const watch = await watchModule.createResearchWatch({
      name: '库存', triggerType: 'news', keywords: ['库存'],
    }, 1, NOW)
    await watchModule.scanResearchWatches({ userId: 1, notify: false, now: NOW })

    expect(await watchModule.deleteResearchWatch(watch.id, 2)).toBe(false)
    expect(await watchModule.deleteResearchWatch(watch.id, 1)).toBe(true)
    const db = await dbModule.getDb()
    const hits = await db.execute('SELECT id FROM research_watch_hit')
    expect(hits.rows).toHaveLength(0)
  })
})
