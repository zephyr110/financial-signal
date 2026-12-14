import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

/**
 * 研究助手编辑驾驶舱面板：提案时解析名称/校验目标，用户确认后才落库；
 * 自选增删改、研究论点与日志复盘更新，示例数据只读。
 */

const tasksMock = vi.hoisted(() => ({
  enqueueMarketBackfill: vi.fn(async () => ({ queued: true })),
  enqueueTask: vi.fn(async () => ({ id: 'task-1', status: 'queued', type: 'desk_tick' })),
  scheduleTaskDrain: vi.fn(),
}))
const notifyMock = vi.hoisted(() => ({
  createNotification: vi.fn(async () => ({ id: 'notice-1' })),
}))

vi.mock('../lib/cockpit/tasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/cockpit/tasks')>()
  return {
    ...actual,
    enqueueTask: tasksMock.enqueueTask,
    scheduleTaskDrain: tasksMock.scheduleTaskDrain,
    enqueueMarketBackfill: tasksMock.enqueueMarketBackfill,
  }
})
vi.mock('../lib/cockpit/notifications', () => notifyMock)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-panel-actions-test-'))
const NOW = '2026-12-13T08:00:00.000Z'

let dbModule: typeof import('../lib/db')
let actions: typeof import('../lib/agent/actions')
let tools: typeof import('../lib/agent/tools')

const watchlistCodes = async (): Promise<string[]> => {
  const db = await dbModule.getDb()
  const res = await db.execute({ sql: 'SELECT code FROM watchlist_items ORDER BY code' })
  return (res.rows as unknown as Array<{ code: string }>).map((row) => String(row.code))
}
const noteOf = async (code: string): Promise<string | null> => {
  const db = await dbModule.getDb()
  const res = await db.execute({ sql: 'SELECT note FROM watchlist_items WHERE code = ?', args: [code] })
  const value = res.rows[0]?.note
  return value == null ? null : String(value)
}

describe('研究助手编辑自选与研究笔记', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    process.env.NEWS_DB_PATH = path.join(dir, 'agent-panel.db')
    vi.resetModules()
    dbModule = await import('../lib/db')
    actions = await import('../lib/agent/actions')
    tools = await import('../lib/agent/tools')
    const db = await dbModule.getDb()
    const symbol = (code: string, name: string, industry: string) => db.execute({
      sql: 'INSERT INTO symbols (code, name, exchange, industry_l1, updated_at) VALUES (?, ?, ?, ?, ?)',
      args: [code, name, code.endsWith('.SH') ? 'SH' : 'SZ', industry, NOW],
    })
    await symbol('600519.SH', '贵州茅台', '白酒')
    await symbol('300750.SZ', '宁德时代', '电池')
    await symbol('000001.SZ', '平安银行', '银行')
    await symbol('601318.SH', '中国平安', '保险')
  })

  const seedThesis = async (input: {
    id: string
    code: string
    title: string
    claim: string
    horizon: string
    status: string
    confidence: string
    invalidation: string[]
  }) => {
    const db = await dbModule.getDb()
    await db.execute({
      sql: `INSERT INTO theses (id, code, title, claim, horizon, status, confidence, invalidation_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        input.id, input.code, input.title, input.claim, input.horizon,
        input.status, input.confidence, JSON.stringify(input.invalidation), NOW, NOW,
      ],
    })
  }

  /** 每个用例从同一基线开始：单跑或用例重试都不依赖前一个用例的写入。 */
  const resetPanelState = async () => {
    const db = await dbModule.getDb()
    await db.execute('DELETE FROM agent_action')
    await db.execute('DELETE FROM watchlist_items')
    await db.execute('DELETE FROM journal_entries')
    await db.execute('DELETE FROM theses')
    await db.execute({
      sql: "INSERT INTO watchlist_items (code, note, created_at) VALUES ('600519.SH', '批价环比走弱', ?)",
      args: [NOW],
    })
    await seedThesis({
      id: 'thesis-real-1', code: '600519.SH', title: '高端白酒需求修复',
      claim: '批价企稳后真实需求回升', horizon: '未来两个季度',
      status: 'active', confidence: '中', invalidation: ['批价跌破 800 元'],
    })
    // 缺主字段的历史脏数据：单字段补丁合法，合并后必须被拦住。
    await seedThesis({
      id: 'thesis-real-2', code: '300750.SZ', title: '储能出货跟踪',
      claim: '', horizon: '下半年',
      status: 'active', confidence: '低', invalidation: ['出货量连续两季下滑'],
    })
    // 期限与失效条数只在合并后非法：API 有上限，Agent 执行也必须拦住。
    await seedThesis({
      id: 'thesis-real-3', code: '600519.SH', title: '渠道库存拐点',
      claim: '三季度渠道库存回落', horizon: '',
      status: 'active', confidence: '中', invalidation: ['库存周转天数继续上升'],
    })
    await seedThesis({
      id: 'thesis-real-4', code: '300750.SZ', title: '海外订单跟踪',
      claim: '欧洲订单年内兑现', horizon: '未来一年',
      status: 'active', confidence: '中',
      invalidation: Array.from({ length: 11 }, (_, index) => `失效条件 ${index + 1}`),
    })
  }

  beforeEach(async () => {
    tasksMock.enqueueMarketBackfill.mockClear()
    notifyMock.createNotification.mockClear()
    await resetPanelState()
  })

  afterAll(async () => {
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('payload 白名单与长度校验在提案前拒绝非法输入', () => {
    expect(() => actions.validateActionPayload('watchlist_add', {})).toThrow('需要股票代码或名称')
    expect(() => actions.validateActionPayload('watchlist_add', { code: '12345' })).toThrow('格式无效')
    expect(() => actions.validateActionPayload('watchlist_add', { code: '600519', note: 'x'.repeat(201) })).toThrow('200')
    expect(() => actions.validateActionPayload('watchlist_remove', { code: 'abc' })).toThrow('有效股票代码')
    // 模型常把代码写成 JSON 数字：安全整数按十进制字符串接受。
    expect(actions.validateActionPayload('watchlist_remove', { code: 600519 })).toEqual({ code: '600519.SH' })
    expect(actions.validateActionPayload('watchlist_note', { code: 600519, note: 'x' }))
      .toEqual({ code: '600519.SH', note: 'x' })
    expect(actions.validateActionPayload('thesis_update', { thesisId: 't1', patch: { code: 600519 } }))
      .toEqual({ thesisId: 't1', patch: { code: '600519.SH' } })
    expect(() => actions.validateActionPayload('watchlist_note', { code: '600519.SH' })).toThrow('note')
    expect(() => actions.validateActionPayload('watchlist_note', { code: '600519.SH', note: 'x'.repeat(201) })).toThrow('200')
    expect(() => actions.validateActionPayload('thesis_update', { thesisId: 't1' })).toThrow('patch')
    expect(() => actions.validateActionPayload('thesis_update', {
      thesisId: 't1', patch: { evidence: ['伪造证据'] },
    })).toThrow('不支持的论点字段')
    expect(() => actions.validateActionPayload('thesis_update', { thesisId: 't1', patch: { status: 'hold' } })).toThrow('状态无效')
    expect(() => actions.validateActionPayload('thesis_update', {
      thesisId: 't1', patch: { title: '建议买入并持有' },
    })).toThrow('禁止表述')
    expect(() => actions.validateActionPayload('thesis_update', { thesisId: 't1', patch: {} })).toThrow('至少需要一个字段')
    expect(() => actions.validateActionPayload('journal_update', { entryId: '1.5', outcomeNote: 'x' })).toThrow('记录 ID')
    expect(() => actions.validateActionPayload('journal_update', { entryId: 1, outcomeNote: 'x'.repeat(501) })).toThrow('500')
    expect(() => actions.validateActionPayload('drop_table' as never, {})).toThrow('动作类型无效')
  })

  it('按名称解析代码，歧义与查无此股时不生成提案', async () => {
    const proposed = await actions.proposeAgentAction({
      type: 'watchlist_add',
      payload: { name: '宁德时代' },
      sessionId: 's-1',
      turnId: 't-1',
    })
    expect(proposed.status).toBe('proposed')
    expect(proposed.payload.code).toBe('300750.SZ')
    expect(proposed.payload.name).toBe('宁德时代')

    await expect(actions.proposeAgentAction({
      type: 'watchlist_add',
      payload: { name: '平安' },
    })).rejects.toThrow('匹配到多只')

    await expect(actions.proposeAgentAction({
      type: 'watchlist_add',
      payload: { name: '不存在的公司' },
    })).rejects.toThrow('未找到')

    // 提案不等于执行。
    expect(await watchlistCodes()).not.toContain('300750.SZ')
  })

  it('确认后加入自选，重复加入不覆盖已有备注', async () => {
    const proposed = await actions.proposeAgentAction({ type: 'watchlist_add', payload: { name: '宁德时代' } })
    const done = await actions.resolveAgentAction(proposed.id, 'confirm')
    expect(done?.status).toBe('confirmed')
    expect(done?.result?.added).toBe(true)
    expect(await watchlistCodes()).toContain('300750.SZ')
    expect(tasksMock.enqueueMarketBackfill).toHaveBeenCalledWith('300750.SZ')
    expect(notifyMock.createNotification).toHaveBeenCalled()
    expect((await notifyMock.createNotification.mock.calls[0] as unknown[])[0]).toMatchObject({ deepLink: '/watchlist' })

    const withNote = await actions.proposeAgentAction({
      type: 'watchlist_add',
      payload: { code: '600519', name: '茅台', note: '跟踪批价' },
    })
    expect(withNote.payload.code).toBe('600519.SH')
    expect(withNote.payload.name).toBe('贵州茅台')
    const noted = await actions.resolveAgentAction(withNote.id, 'confirm')
    expect(noted?.status).toBe('confirmed')
    expect(await noteOf('600519.SH')).toBe('跟踪批价')

    const again = await actions.proposeAgentAction({ type: 'watchlist_add', payload: { code: '600519.SH' } })
    const idempotent = await actions.resolveAgentAction(again.id, 'confirm')
    expect(idempotent?.status).toBe('confirmed')
    expect(idempotent?.result?.existed).toBe(true)
    expect(await noteOf('600519.SH')).toBe('跟踪批价')

    const overwrite = await actions.proposeAgentAction({
      type: 'watchlist_add',
      payload: { code: '600519.SH', note: '批价环比走弱' },
    })
    await actions.resolveAgentAction(overwrite.id, 'confirm')
    expect(await noteOf('600519.SH')).toBe('批价环比走弱')
  })

  it('修改与清除自选备注；不在自选时提案就被拒绝', async () => {
    const proposed = await actions.proposeAgentAction({
      type: 'watchlist_note',
      payload: { code: '600519.SH', note: '等三季报' },
    })
    expect(proposed.payload.name).toBe('贵州茅台')
    const done = await actions.resolveAgentAction(proposed.id, 'confirm')
    expect(done?.status).toBe('confirmed')
    expect(done?.result?.previousNote).toBe('批价环比走弱')
    expect(await noteOf('600519.SH')).toBe('等三季报')

    const clear = await actions.proposeAgentAction({
      type: 'watchlist_note',
      payload: { code: '600519.SH', note: '' },
    })
    const cleared = await actions.resolveAgentAction(clear.id, 'confirm')
    expect(cleared?.status).toBe('confirmed')
    expect(cleared?.result?.note).toBeNull()
    expect(await noteOf('600519.SH')).toBeNull()

    await expect(actions.proposeAgentAction({
      type: 'watchlist_note',
      payload: { code: '601318.SH', note: 'x' },
    })).rejects.toThrow('不在自选中')
  })

  it('移出自选保留原备注；目标不存在时提案失败', async () => {
    await actions.proposeAgentAction({
      type: 'watchlist_note',
      payload: { code: '600519.SH', note: '移出前备注' },
    }).then((action) => actions.resolveAgentAction(action.id, 'confirm'))

    const proposed = await actions.proposeAgentAction({
      type: 'watchlist_remove',
      payload: { code: '600519.SH' },
    })
    const done = await actions.resolveAgentAction(proposed.id, 'confirm')
    expect(done?.status).toBe('confirmed')
    expect(done?.result?.previousNote).toBe('移出前备注')
    expect(await watchlistCodes()).not.toContain('600519.SH')

    await expect(actions.proposeAgentAction({
      type: 'watchlist_remove',
      payload: { code: '600519.SH' },
    })).rejects.toThrow('不在自选中')
  })

  it('确认前目标已被删除时，移出动作仍安全完成', async () => {
    const proposed = await actions.proposeAgentAction({
      type: 'watchlist_remove',
      payload: { code: '600519.SH' },
    })
    const db = await dbModule.getDb()
    await db.execute({ sql: 'DELETE FROM watchlist_items WHERE code = ?', args: ['600519.SH'] })
    const done = await actions.resolveAgentAction(proposed.id, 'confirm')
    expect(done?.status).toBe('confirmed')
    expect(done?.result?.removed).toBe(false)
  })

  it('旧版写入的裸代码行仍可改备注与移出', async () => {
    const db = await dbModule.getDb()
    await db.execute({
      sql: "INSERT INTO watchlist_items (code, note, created_at) VALUES ('601318', '旧备注', ?)",
      args: [NOW],
    })
    const note = await actions.proposeAgentAction({
      type: 'watchlist_note',
      payload: { code: '601318.SH', note: '新备注' },
    })
    const noted = await actions.resolveAgentAction(note.id, 'confirm')
    expect(noted?.status).toBe('confirmed')
    expect(noted?.result?.previousNote).toBe('旧备注')
    expect(await noteOf('601318')).toBe('新备注')

    const remove = await actions.proposeAgentAction({
      type: 'watchlist_remove',
      payload: { code: '601318.SH' },
    })
    const removed = await actions.resolveAgentAction(remove.id, 'confirm')
    expect(removed?.status).toBe('confirmed')
    expect(removed?.result?.previousNote).toBe('新备注')
    expect((await watchlistCodes()).some((code) => code.startsWith('601318'))).toBe(false)
  })

  it('更新研究论点支持部分字段，示例/缺失/合并后非法都被拒绝', async () => {
    const proposed = await actions.proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: 'thesis-real-1', patch: { status: 'weakened', confidence: '低' } },
    })
    expect(proposed.payload.label).toBe('高端白酒需求修复')
    const done = await actions.resolveAgentAction(proposed.id, 'confirm')
    expect(done?.status).toBe('confirmed')
    // 落库的 payload 为去重做过键排序，字段列表只比集合不比顺序。
    expect([...(done?.result?.fields as string[])].sort()).toEqual(['confidence', 'status'])
    expect((done?.result?.previous as Record<string, unknown>).status).toBe('active')

    const db = await dbModule.getDb()
    const row = (await db.execute({ sql: 'SELECT * FROM theses WHERE id = ?', args: ['thesis-real-1'] })).rows[0]
    expect(row.status).toBe('weakened')
    expect(row.confidence).toBe('低')
    expect(JSON.parse(String(row.invalidation_json))).toEqual(['批价跌破 800 元'])
    expect(notifyMock.createNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ deepLink: '/agent?tab=research' }),
    )

    await expect(actions.proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: 'thesis-demo-1', patch: { status: 'broken' } },
    })).rejects.toThrow('示例论点只读')
    await expect(actions.proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: 'missing-thesis', patch: { status: 'broken' } },
    })).rejects.toThrow('研究论点不存在')

    // 单字段合法但合并后主张为空：确认时执行失败，不落库。
    const dirty = await actions.proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: 'thesis-real-2', patch: { status: 'strengthened' } },
    })
    const failed = await actions.resolveAgentAction(dirty.id, 'confirm')
    expect(failed?.status).toBe('failed')
    expect(failed?.errorMessage).toContain('论点未通过校验')
  })

  it('合并后的期限与失效条数在执行时同样被拦截', async () => {
    const horizon = await actions.proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: 'thesis-real-3', patch: { status: 'weakened' } },
    })
    const failedHorizon = await actions.resolveAgentAction(horizon.id, 'confirm')
    expect(failedHorizon?.status).toBe('failed')
    expect(failedHorizon?.errorMessage).toContain('时间范围')

    const many = await actions.proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: 'thesis-real-4', patch: { status: 'weakened' } },
    })
    const failedMany = await actions.resolveAgentAction(many.id, 'confirm')
    expect(failedMany?.status).toBe('failed')
    expect(failedMany?.errorMessage).toContain('1–10')
    expect(await notifyMock.createNotification.mock.calls.length).toBe(0)
  })

  it('语义相同、键序不同的提案复用同一张确认卡', async () => {
    const first = await actions.proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: 'thesis-real-1', patch: { status: 'weakened', confidence: '低' } },
    })
    const second = await actions.proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: 'thesis-real-1', patch: { confidence: '低', status: 'weakened' } },
    })
    expect(second.id).toBe(first.id)
  })

  it('工具暴露日志记录 id，更新复盘支持写入与清除', async () => {
    const db = await dbModule.getDb()
    const inserted = await db.execute({
      sql: `INSERT INTO journal_entries (entry_date, code, action, reason, outcome_note, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: ['2026-12-10', '300750.SZ', 'watch', '跟踪储能出货与海外订单', null, NOW],
    })
    const entryId = Number(inserted.lastInsertRowid)
    expect(entryId).toBeGreaterThan(0)

    const journalText = await tools.getTool('get_journal')?.execute({})
    expect(journalText).toContain(`#${entryId}`)
    expect(journalText).toContain('2026-12-10')

    const proposed = await actions.proposeAgentAction({
      type: 'journal_update',
      payload: { entryId, outcomeNote: '复盘：海外订单低于预期' },
    })
    expect(proposed.payload.label).toContain('2026-12-10')
    const done = await actions.resolveAgentAction(proposed.id, 'confirm')
    expect(done?.status).toBe('confirmed')
    expect(done?.result?.previousNote).toBeNull()
    let row = (await db.execute({ sql: 'SELECT outcome_note FROM journal_entries WHERE id = ?', args: [entryId] })).rows[0]
    expect(row.outcome_note).toBe('复盘：海外订单低于预期')

    const clear = await actions.proposeAgentAction({
      type: 'journal_update',
      payload: { entryId, outcomeNote: '' },
    })
    const cleared = await actions.resolveAgentAction(clear.id, 'confirm')
    expect(cleared?.status).toBe('confirmed')
    expect(cleared?.result?.previousNote).toBe('复盘：海外订单低于预期')
    row = (await db.execute({ sql: 'SELECT outcome_note FROM journal_entries WHERE id = ?', args: [entryId] })).rows[0]
    expect(row.outcome_note).toBeNull()

    const demo = await db.execute({
      sql: `INSERT INTO journal_entries (entry_date, code, action, reason, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      args: ['2026-12-01', '600519.SH', 'review', '【示例】示例日志', NOW],
    })
    await expect(actions.proposeAgentAction({
      type: 'journal_update',
      payload: { entryId: Number(demo.lastInsertRowid), outcomeNote: 'x' },
    })).rejects.toThrow('示例日志只读')
    await expect(actions.proposeAgentAction({
      type: 'journal_update',
      payload: { entryId: 999999, outcomeNote: 'x' },
    })).rejects.toThrow('研究日志不存在')
  })

  it('search_symbols 返回代码与行业，get_watchlist 输出行业', async () => {
    const symbols = await tools.getTool('search_symbols')?.execute({ query: '茅台' })
    expect(symbols).toContain('600519.SH 贵州茅台（白酒）')

    const added = await actions.proposeAgentAction({
      type: 'watchlist_add',
      payload: { code: '600519.SH' },
    })
    await actions.resolveAgentAction(added.id, 'confirm')
    const watchlist = await tools.getTool('get_watchlist')?.execute({})
    expect(watchlist).toContain('600519.SH 贵州茅台')
    expect(watchlist).toContain('行业：白酒')
  })

  it('名称检索把 % 与 _ 当普通字符，不会匹配全库', async () => {
    expect(await tools.getTool('search_symbols')?.execute({ query: '%' })).toContain('没有找到')
    expect(await tools.getTool('search_symbols')?.execute({ query: '_' })).toContain('没有找到')
  })
})
