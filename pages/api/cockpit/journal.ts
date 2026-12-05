import type { NextApiRequest, NextApiResponse } from 'next'
import { getDb } from '../../../lib/db'
import {
  buildMeta,
  ensureMethod,
  ensureSameOrigin,
  noStore,
  queryInt,
  queryString,
  sendData,
  sendError,
} from '../../../lib/cockpit/api'
import { ensureCockpitDemoSeed } from '../../../lib/cockpit/demo'
import { DEMO_JOURNAL_PREFIX } from '../../../lib/cockpit/demo-markers'
import { todayShanghai } from '../../../lib/cockpit/format'
import { normalizeCode } from '../../../lib/cockpit/codes'
import { getJournal } from '../../../lib/cockpit/repo'
import type { JournalEntry } from '../../../lib/cockpit/types'

const ACTIONS = ['watch', 'buy', 'sell', 'hold', 'avoid', 'review']

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body === 'string') {
    try { return JSON.parse(body) as Record<string, unknown> } catch { return {} }
  }
  return body && typeof body === 'object' ? body as Record<string, unknown> : {}
}

/** 只接受数字或纯数字字符串：Number() 会把 true/[2]/'0x10' 这类值强转成合法 id。 */
function parseEntryId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const id = Number(value)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  }
  return null
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET', 'POST', 'PATCH', 'DELETE'])) return
  try {
    if (process.env.COCKPIT_DEMO === '1') await ensureCockpitDemoSeed()

    if (req.method === 'GET') {
      return sendData(res, await getJournal(queryInt(req.query.limit, 20, 1, 100)), await buildMeta())
    }

    if (!ensureSameOrigin(req)) {
      return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    }
    const body = bodyObject(req.body)
    const db = await getDb()

    if (req.method === 'DELETE') {
      // 不能用 queryInt：它会把 0/负数/小数夹到 1，误删 1 号日志。
      const id = parseEntryId(req.query.id)
      if (id == null) {
        return sendError(req, res, 400, 'INVALID_ID', '记录 ID 无效')
      }
      // 示例守卫折叠进写语句；只在 0 行时回查，区分 404 与 409。
      const result = await db.execute({
        sql: 'DELETE FROM journal_entries WHERE id = ? AND COALESCE(reason, ?) NOT LIKE ?',
        args: [id, '', `${DEMO_JOURNAL_PREFIX}%`],
      })
      if (!result.rowsAffected) {
        const target = await db.execute({ sql: 'SELECT reason FROM journal_entries WHERE id = ?', args: [id] })
        const targetRow = target.rows[0]
        if (!targetRow) return sendError(req, res, 404, 'ENTRY_NOT_FOUND', '记录不存在')
        // 与 demo.ts 的种子标记一致：示例日志只读，播种不会补回被删的行。
        return sendError(req, res, 409, 'DEMO_READONLY', '示例日志只读；请记录自己的决定')
      }
      return sendData(res, { id }, await buildMeta())
    }

    if (req.method === 'PATCH') {
      const id = parseEntryId(body.id)
      if (id == null) return sendError(req, res, 400, 'INVALID_ID', '记录 ID 无效')
      // 必须显式传字符串：缺省不能当作清除，否则部分更新会静默清空已有备注。
      if (typeof body.outcomeNote !== 'string') {
        return sendError(req, res, 400, 'INVALID_OUTCOME_NOTE', '复盘备注需为文本')
      }
      // 传空串表示清除复盘备注；超长直接拒绝，不能静默截断。
      const outcomeNote = body.outcomeNote.trim()
      if (outcomeNote.length > 500) {
        return sendError(req, res, 400, 'INVALID_OUTCOME_NOTE', '复盘备注最多 500 字')
      }
      const result = await db.execute({
        sql: 'UPDATE journal_entries SET outcome_note = ? WHERE id = ? AND COALESCE(reason, ?) NOT LIKE ?',
        args: [outcomeNote || null, id, '', `${DEMO_JOURNAL_PREFIX}%`],
      })
      if (!result.rowsAffected) {
        const target = await db.execute({ sql: 'SELECT reason FROM journal_entries WHERE id = ?', args: [id] })
        const targetRow = target.rows[0]
        if (!targetRow) return sendError(req, res, 404, 'ENTRY_NOT_FOUND', '记录不存在')
        return sendError(req, res, 409, 'DEMO_READONLY', '示例日志只读；请记录自己的决定')
      }
      return sendData(res, { id, outcomeNote: outcomeNote || null }, await buildMeta())
    }

    const entryDate = typeof body.entryDate === 'string' ? body.entryDate : todayShanghai()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) {
      return sendError(req, res, 400, 'INVALID_DATE', '记录日期格式应为 YYYY-MM-DD')
    }
    const action = typeof body.action === 'string' ? body.action : ''
    if (!ACTIONS.includes(action)) {
      return sendError(req, res, 400, 'INVALID_ACTION', '决定类型无效')
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (!reason || reason.length > 500) {
      return sendError(req, res, 400, 'INVALID_REASON', '理由需为 1–500 字')
    }
    // 该前缀被判为只读示例数据，用户写进来后就无法再经 UI 修改或删除。
    if (reason.startsWith(DEMO_JOURNAL_PREFIX)) {
      return sendError(req, res, 400, 'DEMO_PREFIX_RESERVED', '「【示例】」前缀保留给示例数据，请换一种写法')
    }
    const rawCode = typeof body.code === 'string' ? body.code.trim() : ''
    let code: string | null = null
    if (rawCode) {
      code = normalizeCode(rawCode)
      if (!code) {
        return sendError(req, res, 400, 'INVALID_CODE', '股票代码应为 600519、600519.SH 或 SH600519')
      }
    }
    const thesisId = typeof body.thesisId === 'string' && body.thesisId.trim() ? body.thesisId.trim() : null
    const rawOutcomeNote = typeof body.outcomeNote === 'string' ? body.outcomeNote.trim() : ''
    if (rawOutcomeNote.length > 500) {
      return sendError(req, res, 400, 'INVALID_OUTCOME_NOTE', '复盘备注最多 500 字')
    }
    const outcomeNote = rawOutcomeNote || null

    if (thesisId) {
      const thesis = await db.execute({ sql: 'SELECT id FROM theses WHERE id = ?', args: [thesisId] })
      if (!thesis.rows[0]) return sendError(req, res, 400, 'THESIS_NOT_FOUND', '关联论点不存在')
    }
    const now = new Date().toISOString()
    const inserted = await db.execute({
      sql: `INSERT INTO journal_entries
        (entry_date, code, action, thesis_id, reason, outcome_note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [entryDate, code, action, thesisId, reason, outcomeNote, now],
    })
    const entry: JournalEntry = {
      id: Number(inserted.lastInsertRowid),
      entryDate,
      code: code || undefined,
      action,
      reason,
      outcomeNote: outcomeNote || undefined,
      createdAt: now,
    }
    noStore(res)
    return res.status(201).json({ data: entry, meta: await buildMeta() })
  } catch (err) {
    console.error('[cockpit/journal]', err instanceof Error ? err.message : err)
    return sendError(req, res, 500, 'JOURNAL_FAILED', '读写研究日志失败')
  }
}
