import path from 'path'
import os from 'os'
import fs from 'fs'
import type { NextApiRequest, NextApiResponse } from 'next'
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

/**
 * 巡检与值守接口：手动巡检只排队后台任务、跨站写入拒绝、值守 CRUD 与扫描
 * 都走服务层校验；接口不泄露模型或内部错误细节。
 */

const tasksMock = vi.hoisted(() => ({
  enqueueTask: vi.fn(async () => ({ id: 'task-1', status: 'queued', type: 'thesis_audit' })),
  scheduleTaskDrain: vi.fn(),
}))

vi.mock('../lib/cockpit/tasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/cockpit/tasks')>()
  return { ...actual, ...tasksMock }
})

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-research-api-test-'))

let auditsHandler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>
let watchesHandler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>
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
    cookies: {},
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

describe('cockpit 巡检与研究值守接口', () => {
  beforeAll(async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    delete process.env.COCKPIT_DEMO
    process.env.NEWS_DB_PATH = path.join(dir, 'cockpit-research-api.db')
    vi.resetModules()
    auditsHandler = (await import('../pages/api/cockpit/thesis-audits')).default
    watchesHandler = (await import('../pages/api/cockpit/research-watches')).default
    dbModule = await import('../lib/db')
    await dbModule.getDb()
  })

  beforeEach(async () => {
    tasksMock.enqueueTask.mockClear()
    tasksMock.scheduleTaskDrain.mockClear()
    const db = await dbModule.getDb()
    await db.execute('DELETE FROM research_watch_hit')
    await db.execute('DELETE FROM research_watch')
  })

  describe('/api/cockpit/thesis-audits', () => {
    it('GET 返回巡检列表并禁止缓存', async () => {
      const res = mockRes()
      await auditsHandler(mockReq('GET'), res)
      expect(res._status).toBe(200)
      expect(res._body.data.audits).toEqual([])
      expect(res._headers['Cache-Control']).toContain('no-store')
    })

    it('手动巡检只入队后台任务，并夹紧条数与通知开关', async () => {
      const res = mockRes()
      await auditsHandler(mockReq('POST', {
        body: { action: 'run', code: '600519.SH', limit: 99, notify: true },
      }), res)
      expect(res._status).toBe(200)
      expect(res._body.data.task.id).toBe('task-1')
      expect(tasksMock.enqueueTask).toHaveBeenCalledWith({
        type: 'thesis_audit',
        params: { limit: 3, notify: false, code: '600519.SH' },
      })
      expect(tasksMock.scheduleTaskDrain).toHaveBeenCalled()
    })

    it('跨站写入被拒绝，未知动作返回 400', async () => {
      const cross = mockRes()
      await auditsHandler(mockReq('POST', {
        headers: { origin: 'https://evil.example', host: 'localhost:3211' },
        body: { action: 'run' },
      }), cross)
      expect(cross._status).toBe(403)
      expect(cross._body.error.code).toBe('ORIGIN_MISMATCH')

      const invalid = mockRes()
      await auditsHandler(mockReq('POST', { body: { action: 'delete-all' } }), invalid)
      expect(invalid._status).toBe(400)
      expect(invalid._body.error.code).toBe('INVALID_ACTION')
      expect(tasksMock.enqueueTask).not.toHaveBeenCalled()
    })

    it('忽略不存在的巡检返回 409，采纳不存在的巡检返回 400', async () => {
      const dismiss = mockRes()
      await auditsHandler(mockReq('POST', { body: { action: 'dismiss', id: 'audit-missing' } }), dismiss)
      expect(dismiss._status).toBe(409)
      expect(dismiss._body.error.code).toBe('AUDIT_NOT_DISMISSABLE')

      const apply = mockRes()
      await auditsHandler(mockReq('POST', { body: { action: 'apply', id: 'audit-missing' } }), apply)
      expect(apply._status).toBe(400)
      expect(apply._body.error.code).toBe('AUDIT_FAILED')
    })
  })

  describe('/api/cockpit/research-watches', () => {
    it('创建、读取、启停、扫描与删除走同一接口', async () => {
      const created = mockRes()
      await watchesHandler(mockReq('POST', {
        body: { name: '渠道库存', triggerType: 'news', keywords: ['库存'] },
      }), created)
      expect(created._status).toBe(200)
      const watch = created._body.data.watch
      expect(watch.name).toBe('渠道库存')
      expect(created._body.data.watches).toHaveLength(1)

      const listed = mockRes()
      await watchesHandler(mockReq('GET'), listed)
      expect(listed._body.data.watches).toHaveLength(1)

      const patched = mockRes()
      await watchesHandler(mockReq('PATCH', { body: { id: watch.id, enabled: false } }), patched)
      expect(patched._status).toBe(200)
      expect(patched._body.data.watch.enabled).toBe(false)

      const scanned = mockRes()
      await watchesHandler(mockReq('POST', { body: { action: 'scan' } }), scanned)
      expect(scanned._status).toBe(200)
      expect(scanned._body.data.scanned).toBe(0)
      expect(scanned._body.data.skipped[0].reason).toContain('停用')

      const removed = mockRes()
      await watchesHandler(mockReq('DELETE', { query: { id: watch.id } }), removed)
      expect(removed._status).toBe(200)
      expect(removed._body.data.watches).toHaveLength(0)

      const missing = mockRes()
      await watchesHandler(mockReq('DELETE', { query: { id: watch.id } }), missing)
      expect(missing._status).toBe(404)
      expect(missing._body.error.code).toBe('WATCH_NOT_FOUND')
    })

    it('校验失败返回 400 且不落库', async () => {
      const res = mockRes()
      await watchesHandler(mockReq('POST', {
        body: { name: '没有关键词', triggerType: 'news', keywords: [] },
      }), res)
      expect(res._status).toBe(400)
      expect(res._body.error.code).toBe('WATCH_FAILED')

      const listed = mockRes()
      await watchesHandler(mockReq('GET'), listed)
      expect(listed._body.data.watches).toHaveLength(0)
    })

    it('跨站写入被拒绝，来源相同则允许', async () => {
      const cross = mockRes()
      await watchesHandler(mockReq('POST', {
        headers: { origin: 'https://evil.example', host: 'localhost:3211' },
        body: { name: '测试', triggerType: 'news', keywords: ['库存'] },
      }), cross)
      expect(cross._status).toBe(403)

      const same = mockRes()
      await watchesHandler(mockReq('POST', {
        headers: { origin: 'http://localhost:3211', host: 'localhost:3211' },
        body: { name: '测试', triggerType: 'news', keywords: ['库存'] },
      }), same)
      expect(same._status).toBe(200)
    })
  })
})
