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
      const id = Number(req.query.id)
      if (!Number.isSafeInteger(id) || id <= 0) {
        return sendError(req, res, 400, 'INVALID_ID', '记录 ID 无效')
      }
      const target = await db.execute({ sql: 'SELECT reason FROM journal_entries WHERE id = ?', args: [id] })
      const targetRow = target.rows[0]
      if (!targetRow) return sendError(req, res, 404, 'ENTRY_NOT_FOUND', '记录不存在')
      // 与 demo.ts 的种子标记一致：示例日志只读，播种不会补回被删的行。
      if (String(targetRow.reason ?? '').startsWith('【示例】')) {
        return sendError(req, res, 409, 'DEMO_READONLY', '示例日志只读；请记录自己的决定')
      }
      await db.execute({ sql: 'DELETE FROM journal_entries WHERE id = ?', args: [id] })
      noStore(res)
      return res.status(200).json({ data: { id }, meta: await buildMeta() })
    }

    if (req.method === 'PATCH') {
      const id = Number(body.id)
      if (!Number.isInteger(id) || id <= 0) return sendError(req, res, 400, 'INVALID_ID', '记录 ID 无效')
      // 必须显式传字符串：缺省不能当作清除，否则部分更新会静默清空已有备注。
      if (typeof body.outcomeNote !== 'string') {
        return sendError(req, res, 400, 'INVALID_OUTCOME_NOTE', '复盘备注需为文本')
      }
      const target = await db.execute({ sql: 'SELECT reason FROM journal_entries WHERE id = ?', args: [id] })
      const targetRow = target.rows[0]
      if (!targetRow) return sendError(req, res, 404, 'ENTRY_NOT_FOUND', '记录不存在')
      if (String(targetRow.reason ?? '').startsWith('【示例】')) {
        return sendError(req, res, 409, 'DEMO_READONLY', '示例日志只读；请记录自己的决定')
      }
      // 传空串表示清除复盘备注。
      const outcomeNote = body.outcomeNote.trim().slice(0, 500)
      const result = await db.execute({
        sql: 'UPDATE journal_entries SET outcome_note = ? WHERE id = ?',
        args: [outcomeNote || null, id],
      })
      if (!result.rowsAffected) return sendError(req, res, 404, 'ENTRY_NOT_FOUND', '记录不存在')
      noStore(res)
      return res.status(200).json({ data: { id, outcomeNote: outcomeNote || null }, meta: await buildMeta() })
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
    const rawCode = typeof body.code === 'string' ? body.code.trim() : ''
    let code: string | null = null
    if (rawCode) {
      code = normalizeCode(rawCode)
      if (!code) {
        return sendError(req, res, 400, 'INVALID_CODE', '股票代码应为 600519、600519.SH 或 SH600519')
      }
    }
    const thesisId = typeof body.thesisId === 'string' && body.thesisId.trim() ? body.thesisId.trim() : null
    const outcomeNote = typeof body.outcomeNote === 'string' ? body.outcomeNote.trim().slice(0, 500) : null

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
