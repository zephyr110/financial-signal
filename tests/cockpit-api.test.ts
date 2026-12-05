import path from 'path'
import os from 'os'
import fs from 'fs'
import type { NextApiRequest, NextApiResponse } from 'next'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

/**
 * 驾驶舱写入接口的边界：日志必须真正落库，任务参数在入队前就被拒绝，
 * 跨站写入不能靠页面按钮隐藏。使用临时 SQLite，不触碰真实账号与数据。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-api-test-'))
let journalHandler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>
let tasksHandler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>
let thesesHandler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>
let dbModule: typeof import('../lib/db')

function mockReq(method: string, options: {
  query?: Record<string, string>
  body?: unknown
  headers?: Record<string, string>
} = {}): NextApiRequest {
  return {
    method,
    query: options.query || {},
    body: options.body,
    headers: options.headers || {},
  } as unknown as NextApiRequest
}

function mockRes() {
  const res: any = {
    _status: 200,
    _body: null,
    _headers: {} as Record<string, unknown>,
    status(code: number) { this._status = code; return this },
    setHeader(name: string, value: unknown) { this._headers[name] = value; return this },
    json(body: unknown) { this._body = body; return this },
  }
  return res as NextApiResponse & typeof res
}

describe('cockpit API', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    delete process.env.COCKPIT_DEMO
    process.env.NEWS_DB_PATH = path.join(dir, 'cockpit-api.db')
    vi.resetModules()
    journalHandler = (await import('../pages/api/cockpit/journal')).default
    tasksHandler = (await import('../pages/api/cockpit/tasks')).default
    thesesHandler = (await import('../pages/api/cockpit/theses')).default
    dbModule = await import('../lib/db')
    await dbModule.getDb()
  })

  describe('/api/cockpit/journal', () => {
    it('GET 返回空日志并禁止缓存', async () => {
      const res = mockRes()
      await journalHandler(mockReq('GET'), res)
      expect(res._status).toBe(200)
      expect(res._body.data).toEqual([])
      expect(res._headers['Cache-Control']).toContain('no-store')
    })

    it('跨站来源拒绝写入', async () => {
      const res = mockRes()
      await journalHandler(mockReq('POST', {
        headers: { origin: 'https://evil.example', host: 'localhost:3211' },
        body: { action: 'watch', reason: '测试' },
      }), res)
      expect(res._status).toBe(403)
      expect(res._body.error.code).toBe('ORIGIN_MISMATCH')
    })

    it.each([
      [{ action: 'trade', reason: '测试' }, 'INVALID_ACTION'],
      [{ action: 'watch', reason: '   ' }, 'INVALID_REASON'],
      [{ action: 'watch', reason: 'x'.repeat(501) }, 'INVALID_REASON'],
      [{ entryDate: '2026/10/22', action: 'watch', reason: '测试' }, 'INVALID_DATE'],
      [{ action: 'watch', reason: '测试', code: 'x'.repeat(21) }, 'INVALID_CODE'],
    ])('非法输入 %j 返回 400', async (body, code) => {
      const res = mockRes()
      await journalHandler(mockReq('POST', { body }), res)
      expect(res._status).toBe(400)
      expect(res._body.error.code).toBe(code)
    })

    it('不存在的关联论点不写入', async () => {
      const res = mockRes()
      await journalHandler(mockReq('POST', {
        body: { action: 'watch', reason: '测试', thesisId: 'thesis-missing' },
      }), res)
      expect(res._status).toBe(400)
      expect(res._body.error.code).toBe('THESIS_NOT_FOUND')
    })

    it('合法记录 201 落库，并且 GET 能读回', async () => {
      const res = mockRes()
      await journalHandler(mockReq('POST', {
        body: {
          entryDate: '2026-10-22',
          action: 'watch',
          reason: '先观察广度能否回到 50% 以上',
          code: '600519.SH',
        },
      }), res)
      expect(res._status).toBe(201)
      expect(res._body.data).toMatchObject({
        entryDate: '2026-10-22',
        action: 'watch',
        code: '600519.SH',
      })

      const listed = mockRes()
      await journalHandler(mockReq('GET', { query: { limit: '10' } }), listed)
      expect(listed._status).toBe(200)
      expect(listed._body.data).toHaveLength(1)
      expect(listed._body.data[0].reason).toBe('先观察广度能否回到 50% 以上')
    })

    it.each([
      ['600519', '600519.SH'],
      ['SH600519', '600519.SH'],
      ['000001', '000001.SZ'],
    ])('代码 %s 写入前归一化为 %s', async (input, expected) => {
      const res = mockRes()
      await journalHandler(mockReq('POST', {
        body: { action: 'watch', reason: '代码归一化测试', code: input },
      }), res)
      expect(res._status).toBe(201)
      expect(res._body.data.code).toBe(expected)
    })

    it('小数 limit 不会把非法 SQL 参数传给 SQLite', async () => {
      const res = mockRes()
      await journalHandler(mockReq('GET', { query: { limit: '2.5' } }), res)
      expect(res._status).toBe(200)
      expect(Array.isArray(res._body.data)).toBe(true)
    })

    it('PATCH 补记复盘备注并可清除', async () => {
      const created = mockRes()
      await journalHandler(mockReq('POST', { body: { action: 'review', reason: '复盘备注测试' } }), created)
      expect(created._status).toBe(201)
      const id = created._body.data.id as number

      const patched = mockRes()
      await journalHandler(mockReq('PATCH', { body: { id, outcomeNote: '事后看，等待广度确认是对的' } }), patched)
      expect(patched._status).toBe(200)
      expect(patched._body.data).toEqual({ id, outcomeNote: '事后看，等待广度确认是对的' })

      const listed = mockRes()
      await journalHandler(mockReq('GET', { query: { limit: '100' } }), listed)
      expect(listed._body.data.find((entry: any) => entry.id === id).outcomeNote)
        .toBe('事后看，等待广度确认是对的')

      // 空串表示清除；GET 读回时映射为 undefined。
      const cleared = mockRes()
      await journalHandler(mockReq('PATCH', { body: { id, outcomeNote: '' } }), cleared)
      expect(cleared._status).toBe(200)
      expect(cleared._body.data.outcomeNote).toBeNull()

      const reread = mockRes()
      await journalHandler(mockReq('GET', { query: { limit: '100' } }), reread)
      expect(reread._body.data.find((entry: any) => entry.id === id).outcomeNote).toBeUndefined()
    })

    it.each([
      [{ id: 0, outcomeNote: 'x' }, 400, 'INVALID_ID'],
      [{ id: 99999, outcomeNote: 'x' }, 404, 'ENTRY_NOT_FOUND'],
      [{ id: 1, outcomeNote: 42 }, 400, 'INVALID_OUTCOME_NOTE'],
      [{ id: 1 }, 400, 'INVALID_OUTCOME_NOTE'],
    ])('PATCH 非法输入 %j 被拒绝', async (body, status, code) => {
      const res = mockRes()
      await journalHandler(mockReq('PATCH', { body }), res)
      expect(res._status).toBe(status)
      expect(res._body.error.code).toBe(code)
    })

    it('DELETE 删除记录，重复删除与缺参分别报错', async () => {
      const created = mockRes()
      await journalHandler(mockReq('POST', { body: { action: 'avoid', reason: '准备删除的记录' } }), created)
      const id = created._body.data.id as number

      const deleted = mockRes()
      await journalHandler(mockReq('DELETE', { query: { id: String(id) } }), deleted)
      expect(deleted._status).toBe(200)
      expect(deleted._body.data).toEqual({ id })

      const again = mockRes()
      await journalHandler(mockReq('DELETE', { query: { id: String(id) } }), again)
      expect(again._status).toBe(404)
      expect(again._body.error.code).toBe('ENTRY_NOT_FOUND')

      const missing = mockRes()
      await journalHandler(mockReq('DELETE'), missing)
      expect(missing._status).toBe(400)
      expect(missing._body.error.code).toBe('INVALID_ID')

      // 0/负数不能被夹到 1 号记录上。
      for (const bad of ['0', '-5']) {
        const invalid = mockRes()
        await journalHandler(mockReq('DELETE', { query: { id: bad } }), invalid)
        expect(invalid._status).toBe(400)
        expect(invalid._body.error.code).toBe('INVALID_ID')
      }
    })

    it('示例日志只读：PATCH/DELETE 返回 409 且行保留', async () => {
      const db = await dbModule.getDb()
      const seeded = await db.execute({
        sql: `INSERT INTO journal_entries
                (entry_date, code, action, thesis_id, reason, outcome_note, created_at)
              VALUES ('2026-10-22', NULL, 'watch', NULL, '【示例】演示日志', NULL, ?)`,
        args: [new Date().toISOString()],
      })
      const id = Number(seeded.lastInsertRowid)

      const patched = mockRes()
      await journalHandler(mockReq('PATCH', { body: { id, outcomeNote: '不该写入' } }), patched)
      expect(patched._status).toBe(409)
      expect(patched._body.error.code).toBe('DEMO_READONLY')

      const deleted = mockRes()
      await journalHandler(mockReq('DELETE', { query: { id: String(id) } }), deleted)
      expect(deleted._status).toBe(409)
      expect(deleted._body.error.code).toBe('DEMO_READONLY')

      const row = await db.execute({
        sql: 'SELECT reason, outcome_note FROM journal_entries WHERE id = ?',
        args: [id],
      })
      expect(row.rows).toHaveLength(1)
      expect(row.rows[0]?.outcome_note).toBeNull()
    })

    it('不支持的方法返回 405 与 Allow', async () => {
      const res = mockRes()
      await journalHandler(mockReq('PUT'), res)
      expect(res._status).toBe(405)
      expect(res._headers.Allow).toBe('GET, POST, PATCH, DELETE')
    })
  })

  describe('/api/cockpit/theses', () => {
    const baseThesis = {
      code: '600519.SH',
      title: '消费复苏的持续性',
      claim: '白酒与家电的高频动销回暖能延续到年底',
      horizon: '3 个月',
      confidence: '中',
      invalidation: ['高频动销数据连续两周转弱'],
    }

    async function createThesis(extra: Record<string, unknown> = {}) {
      const res = mockRes()
      await thesesHandler(mockReq('POST', { body: { ...baseThesis, ...extra } }), res)
      return res
    }

    it('创建论点时写入证据并统计方向', async () => {
      const res = await createThesis({
        evidence: [
          { direction: 'support', summary: '渠道调研显示动销环比改善', sourceDocumentId: 'doc-1', observedAt: '2026-10-20' },
          { direction: 'oppose', summary: '库存周转天数仍在高位' },
          { direction: 'neutral', summary: '等待月度数据验证' },
        ],
      })
      expect(res._status).toBe(201)
      const thesis = res._body.data.find((item: any) => item.title === baseThesis.title)
      expect(thesis).toBeTruthy()
      expect(thesis.evidence).toHaveLength(3)
      expect(thesis.supportCount).toBe(1)
      expect(thesis.opposeCount).toBe(1)
      const support = thesis.evidence.find((e: any) => e.direction === 'support')
      expect(support.sourceDocumentId).toBe('doc-1')
      expect(support.observedAt).toBe('2026-10-20')
      // 证据按录入顺序返回：编辑器保存时原样回传，顺序不能每次保存都翻转。
      expect(thesis.evidence.map((e: any) => e.summary)).toEqual([
        '渠道调研显示动销环比改善',
        '库存周转天数仍在高位',
        '等待月度数据验证',
      ])
    })

    it('空白 observedAt 由服务端回填，不落空字符串', async () => {
      const res = await createThesis({
        title: '观察时间回填测试',
        evidence: [{ direction: 'support', summary: '回填用证据', observedAt: '   ' }],
      })
      expect(res._status).toBe(201)
      const thesis = res._body.data.find((item: any) => item.title === '观察时间回填测试')
      expect(thesis.evidence[0].observedAt).toBeTruthy()
      expect(String(thesis.evidence[0].observedAt).trim()).not.toBe('')
    })

    it('更新传 evidence 整体替换，不传则保留原证据', async () => {
      const title = '证据替换测试论点'
      const created = await createThesis({
        title,
        evidence: [
          { direction: 'support', summary: '第一条证据' },
          { direction: 'oppose', summary: '第二条证据' },
        ],
      })
      const thesis = created._body.data.find((item: any) => item.title === title)
      expect(thesis.evidence).toHaveLength(2)

      const replaced = mockRes()
      await thesesHandler(mockReq('POST', {
        body: {
          ...baseThesis,
          id: thesis.id,
          title: '证据替换测试论点（改）',
          evidence: [{ direction: 'oppose', summary: '只留这一条' }],
        },
      }), replaced)
      expect(replaced._status).toBe(200)
      const updated = replaced._body.data.find((item: any) => item.id === thesis.id)
      expect(updated.evidence).toHaveLength(1)
      expect(updated.evidence[0].summary).toBe('只留这一条')

      const untouched = mockRes()
      await thesesHandler(mockReq('POST', {
        body: { ...baseThesis, id: thesis.id, title: '证据替换测试论点（再改）' },
      }), untouched)
      expect(untouched._status).toBe(200)
      const kept = untouched._body.data.find((item: any) => item.id === thesis.id)
      expect(kept.evidence).toHaveLength(1)
      expect(kept.evidence[0].summary).toBe('只留这一条')
    })

    it.each([
      [{ direction: 'maybe', summary: 'x' }],
      [{ direction: 'support', summary: '   ' }],
      [{ direction: 'support', summary: 'x'.repeat(201) }],
      ['not-an-object'],
    ])('非法证据 %j 返回 400', async (item) => {
      const res = await createThesis({ evidence: [item] })
      expect(res._status).toBe(400)
      expect(res._body.error.code).toBe('INVALID_EVIDENCE')
    })

    it('证据不是数组时返回 400', async () => {
      const res = await createThesis({ evidence: 'oops' })
      expect(res._status).toBe(400)
      expect(res._body.error.code).toBe('INVALID_EVIDENCE')
    })

    it('DELETE 连带清理论点与证据', async () => {
      const title = '待删除的论点'
      const created = await createThesis({
        title,
        evidence: [{ direction: 'support', summary: '删除时一并清掉' }],
      })
      const thesis = created._body.data.find((item: any) => item.title === title)

      const deleted = mockRes()
      await thesesHandler(mockReq('DELETE', { query: { id: thesis.id } }), deleted)
      expect(deleted._status).toBe(200)
      expect(deleted._body.data.some((item: any) => item.id === thesis.id)).toBe(false)

      const db = await dbModule.getDb()
      const rows = await db.execute({
        sql: 'SELECT COUNT(*) AS n FROM thesis_evidence WHERE thesis_id = ?',
        args: [thesis.id],
      })
      expect(Number(rows.rows[0].n)).toBe(0)
    })
  })

  describe('/api/cockpit/tasks', () => {
    it('跨站来源拒绝派发', async () => {
      const res = mockRes()
      await tasksHandler(mockReq('POST', {
        headers: { origin: 'https://evil.example', host: 'localhost:3211' },
        body: { type: 'daily_brief', params: {} },
      }), res)
      expect(res._status).toBe(403)
      expect(res._body.error.code).toBe('ORIGIN_MISMATCH')
    })

    it('非法任务类型返回可选类型列表', async () => {
      const res = mockRes()
      await tasksHandler(mockReq('POST', { body: { type: 'trade_now' } }), res)
      expect(res._status).toBe(400)
      expect(res._body.error.code).toBe('INVALID_TASK_TYPE')
      expect(res._body.error.details.allowed).toContain('daily_brief')
    })

    it.each([
      [{ type: 'daily_brief', params: { tradeDate: '2026/10/22' } }, 'INVALID_DATE'],
      [{ type: 'ask', params: { question: 'x'.repeat(2001) } }, 'INVALID_QUESTION'],
      [{ type: 'ask', params: { question: '   ' } }, 'INVALID_QUESTION'],
      [{ type: 'symbol_deep_dive', params: { code: 'x'.repeat(21) } }, 'INVALID_CODE'],
      [{ type: 'symbol_deep_dive', params: { code: '  ' } }, 'INVALID_CODE'],
      [{ type: 'ask', params: { blob: 'x'.repeat(8300) } }, 'PARAMS_TOO_LARGE'],
    ])('非法参数 %j 在入队前拒绝', async (body, code) => {
      const res = mockRes()
      await tasksHandler(mockReq('POST', { body }), res)
      expect(res._status).toBe(400)
      expect(res._body.error.code).toBe(code)
    })

    it('GET 列表按接口格式返回', async () => {
      const res = mockRes()
      await tasksHandler(mockReq('GET', { query: { limit: '5' } }), res)
      expect(res._status).toBe(200)
      expect(Array.isArray(res._body.data)).toBe(true)
      expect(res._headers['Cache-Control']).toContain('no-store')
    })
  })

  afterAll(async () => {
    const db = await dbModule.getDb()
    await db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
