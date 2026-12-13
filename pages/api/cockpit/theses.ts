import crypto from 'crypto'
import type { NextApiRequest, NextApiResponse } from 'next'
import { getDb } from '../../../lib/db'
import {
  buildMeta,
  ensureMethod,
  ensureSameOrigin,
  noStore,
  queryString,
  sendData,
  sendError,
} from '../../../lib/cockpit/api'
import { normalizeCode } from '../../../lib/cockpit/codes'
import { ensureCockpitDemoSeed } from '../../../lib/cockpit/demo'
import { DEMO_THESIS_ID_PREFIX } from '../../../lib/cockpit/demo-markers'
import { getTheses } from '../../../lib/cockpit/repo'
import {
  EVIDENCE_DIRECTIONS,
  EVIDENCE_MAX_ITEMS,
  EVIDENCE_OBSERVED_AT_MAX,
  EVIDENCE_SOURCE_ID_MAX,
  EVIDENCE_SUMMARY_MAX,
} from '../../../lib/cockpit/thesis-evidence'
import { CONFIDENCE_LABELS, THESIS_STATUSES } from '../../../lib/cockpit/types'
import { validateThesis } from '../../../lib/cockpit/validators'

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body === 'string') {
    try { return JSON.parse(body) as Record<string, unknown> } catch { return {} }
  }
  return body && typeof body === 'object' ? body as Record<string, unknown> : {}
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!ensureMethod(req, res, ['GET', 'POST', 'DELETE'])) return
  try {
    if (process.env.COCKPIT_DEMO === '1') await ensureCockpitDemoSeed()

    if (req.method === 'GET') {
      return sendData(res, await getTheses(), await buildMeta())
    }

    if (!ensureSameOrigin(req)) return sendError(req, res, 403, 'ORIGIN_MISMATCH', '拒绝跨站写入')
    const body = req.method === 'POST' ? bodyObject(req.body) : {}
    const db = await getDb()

    if (req.method === 'DELETE') {
      const id = queryString(req.query.id) || ''
      if (!id || id.length > 80) return sendError(req, res, 400, 'INVALID_ID', '论点 ID 无效')
      if (id.startsWith(DEMO_THESIS_ID_PREFIX)) {
        return sendError(req, res, 409, 'DEMO_READONLY', '示例论点只读；请新建自己的论点')
      }
      await db.execute({ sql: 'DELETE FROM thesis_evidence WHERE thesis_id = ?', args: [id] })
      await db.execute({ sql: 'DELETE FROM theses WHERE id = ?', args: [id] })
      return sendData(res, await getTheses(), await buildMeta())
    }

    const code = normalizeCode(body.code)
    if (!code) return sendError(req, res, 400, 'INVALID_CODE', '股票代码无效')
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    const claim = typeof body.claim === 'string' ? body.claim.trim() : ''
    const horizon = typeof body.horizon === 'string' ? body.horizon.trim() : ''
    if (!horizon || horizon.length > 40) {
      return sendError(req, res, 400, 'INVALID_HORIZON', '时间范围需为 1–40 字')
    }
    const status = typeof body.status === 'string' ? body.status : 'active'
    if (!(THESIS_STATUSES as readonly string[]).includes(status)) {
      return sendError(req, res, 400, 'INVALID_STATUS', '论点状态无效')
    }
    const confidence = typeof body.confidence === 'string' ? body.confidence : '中'
    if (!(CONFIDENCE_LABELS as readonly string[]).includes(confidence)) {
      return sendError(req, res, 400, 'INVALID_CONFIDENCE', '置信度应为低、中或高')
    }
    if (!Array.isArray(body.invalidation)) {
      return sendError(req, res, 400, 'INVALID_INVALIDATION', '论点必须包含失效条件数组')
    }
    const invalidation = body.invalidation
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
    if (invalidation.length === 0 || invalidation.length > 10 || invalidation.some((line) => line.length > 160)) {
      return sendError(req, res, 400, 'INVALID_INVALIDATION', '失效条件需为 1–10 条，每条不超过 160 字')
    }
    const validation = validateThesis({ title, claim, invalidation })
    if (!validation.ok) {
      return sendError(req, res, 400, 'THESIS_VALIDATION', '论点内容未通过校验', {
        issues: validation.issues.filter((issue) => issue.severity === 'fail'),
      })
    }

    const requestedId = typeof body.id === 'string' ? body.id.trim() : ''
    if (requestedId.length > 80) return sendError(req, res, 400, 'INVALID_ID', '论点 ID 无效')
    if (requestedId.startsWith(DEMO_THESIS_ID_PREFIX)) {
      return sendError(req, res, 409, 'DEMO_READONLY', '示例论点只读；请新建自己的论点')
    }
    const now = new Date().toISOString()
    // evidence 缺省表示"不动已有证据"；显式传数组则整体替换。
    const rawEvidence = body.evidence
    let evidence: Array<{ direction: string; summary: string; sourceDocumentId: string | null; observedAt: string }> | null = null
    if (rawEvidence !== undefined) {
      if (!Array.isArray(rawEvidence) || rawEvidence.length > EVIDENCE_MAX_ITEMS) {
        return sendError(req, res, 400, 'INVALID_EVIDENCE', `证据需为不超过 ${EVIDENCE_MAX_ITEMS} 条的数组`)
      }
      evidence = []
      for (const item of rawEvidence) {
        const row = item && typeof item === 'object' ? item as Record<string, unknown> : {}
        const direction = typeof row.direction === 'string' ? row.direction : ''
        if (!(EVIDENCE_DIRECTIONS as readonly string[]).includes(direction)) {
          return sendError(req, res, 400, 'INVALID_EVIDENCE', '证据方向应为 support、oppose 或 neutral')
        }
        const summary = typeof row.summary === 'string' ? row.summary.trim() : ''
        if (!summary || summary.length > EVIDENCE_SUMMARY_MAX) {
          return sendError(req, res, 400, 'INVALID_EVIDENCE', `证据描述需为 1–${EVIDENCE_SUMMARY_MAX} 字`)
        }
        const sourceDocumentId = typeof row.sourceDocumentId === 'string' ? row.sourceDocumentId.trim() : ''
        if (sourceDocumentId.length > EVIDENCE_SOURCE_ID_MAX) {
          return sendError(req, res, 400, 'INVALID_EVIDENCE', '来源文档 ID 过长')
        }
        const observedAtRaw = typeof row.observedAt === 'string' ? row.observedAt.trim() : ''
        let observedAt = now
        if (observedAtRaw) {
          // 无法解析的时间会让"最新证据"判断错乱，明确拒绝而不是静默回填保存时刻。
          if (observedAtRaw.length > EVIDENCE_OBSERVED_AT_MAX || !Number.isFinite(Date.parse(observedAtRaw))) {
            return sendError(req, res, 400, 'INVALID_EVIDENCE', '证据观察时间格式无效')
          }
          observedAt = observedAtRaw
        }
        evidence.push({ direction, summary, sourceDocumentId: sourceDocumentId || null, observedAt })
      }
    }

    let id = requestedId
    const tx = await db.transaction('write')
    try {
      if (id) {
        const existing = await tx.execute({ sql: 'SELECT id FROM theses WHERE id = ?', args: [id] })
        if (!existing.rows[0]) {
          await tx.rollback()
          return sendError(req, res, 404, 'THESIS_NOT_FOUND', '论点不存在')
        }
        await tx.execute({
          sql: `UPDATE theses SET code = ?, title = ?, claim = ?, horizon = ?, status = ?,
                confidence = ?, invalidation_json = ?, updated_at = ? WHERE id = ?`,
          args: [code, title, claim, horizon, status, confidence, JSON.stringify(invalidation), now, id],
        })
      } else {
        id = crypto.randomUUID()
        await tx.execute({
          sql: `INSERT INTO theses
                (id, code, title, claim, horizon, status, confidence, invalidation_json,
                 created_at, updated_at, last_reviewed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          args: [id, code, title, claim, horizon, status, confidence, JSON.stringify(invalidation), now, now],
        })
      }
      if (evidence) {
        await tx.execute({ sql: 'DELETE FROM thesis_evidence WHERE thesis_id = ?', args: [id] })
        if (evidence.length > 0) {
          // 一次多行 INSERT，省去逐行往返；同样在事务内，保持整体替换的原子性。
          const placeholders = evidence.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')
          const args: Array<string | null> = []
          for (const item of evidence) {
            args.push(id, item.direction, item.summary, item.sourceDocumentId, item.observedAt, now)
          }
          await tx.execute({
            sql: `INSERT INTO thesis_evidence
                  (thesis_id, direction, summary, source_document_id, observed_at, created_at)
                  VALUES ${placeholders}`,
            args,
          })
        }
      }
      await tx.commit()
    } catch (err) {
      try { await tx.rollback() } catch { /* tx already closed */ }
      throw err
    }
    if (requestedId) return sendData(res, await getTheses(), await buildMeta())
    noStore(res)
    return res.status(201).json({ data: await getTheses(), meta: await buildMeta() })
  } catch (err) {
    console.error('[cockpit/theses]', err instanceof Error ? err.message : err)
    return sendError(req, res, 500, 'THESES_FAILED', '读写论点失败')
  }
}
