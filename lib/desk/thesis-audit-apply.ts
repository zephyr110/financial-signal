/**
 * 采纳巡检建议的编排层。
 * 单独成文件，避免 thesis-audit（任务侧）与 actions（提案侧）互相 import 成环；
 * 采纳仍走 thesis_update 的 propose→confirm 通道，保留审计与幂等。
 */
import { getDb } from '../db'
import {
  getAgentAction,
  proposeAgentAction,
  resolveAgentAction,
  type AgentActionView,
} from '../agent/actions'
import type { ConfidenceLabel, ThesisStatus } from '../cockpit/types'
import { getThesisAudit, markThesisAuditApplied } from './thesis-audit'

export interface ApplyThesisAuditResult {
  auditId: string
  thesisId: string
  action: AgentActionView | null
  alreadyApplied: boolean
}

/** 同一巡检的并发采纳只放一个请求进来，避免两次确认产生两条动作。 */
const inFlight = new Set<string>()

async function currentThesisUpdatedAt(thesisId: string): Promise<string | null> {
  const db = await getDb()
  const res = await db.execute({
    sql: 'SELECT updated_at FROM theses WHERE id = ?',
    args: [thesisId],
  })
  return res.rows[0] ? String(res.rows[0].updated_at) : null
}

export async function applyThesisAudit(
  auditId: string,
  userId?: number | null,
): Promise<ApplyThesisAuditResult> {
  const id = (auditId || '').trim()
  if (!id) throw new Error('缺少巡检 ID')
  if (inFlight.has(id)) throw new Error('该巡检正在采纳，请稍候')
  inFlight.add(id)
  try {
    const audit = await getThesisAudit(id)
    if (!audit) throw new Error('巡检不存在')

    if (audit.appliedAt) {
      const db = await getDb()
      const row = await db.execute({
        sql: 'SELECT applied_action_id FROM thesis_audit WHERE id = ?',
        args: [id],
      })
      const actionId = row.rows[0] ? String(row.rows[0].applied_action_id || '') : ''
      const action = actionId ? await getAgentAction(actionId, userId) : null
      return { auditId: id, thesisId: audit.thesisId, action, alreadyApplied: true }
    }
    if (audit.dismissedAt) throw new Error('该巡检已忽略，不能采纳')
    if (!audit.suggestedPatch) throw new Error('该巡检没有可采纳的建议')
    if (audit.stale) throw new Error('论点在巡检后已被编辑，建议已过期，请重新巡检')

    // reason 只用于界面展示；论点补丁只接受状态与置信度，透传会被校验拒绝。
    const patch: { status?: ThesisStatus; confidence?: ConfidenceLabel } = {}
    if (audit.suggestedPatch.status) patch.status = audit.suggestedPatch.status
    if (audit.suggestedPatch.confidence) patch.confidence = audit.suggestedPatch.confidence
    if (!patch.status && !patch.confidence) throw new Error('该巡检没有可采纳的建议')

    const action = await proposeAgentAction({
      type: 'thesis_update',
      payload: { thesisId: audit.thesisId, patch },
      userId,
    })

    let resolved: AgentActionView | null = action
    if (action.status === 'proposed') {
      // 确认前再看一次论点版本：从读到确认之间的用户编辑同样不能被覆盖。
      const latest = await currentThesisUpdatedAt(audit.thesisId)
      if (!latest || latest !== audit.thesisUpdatedAt) {
        throw new Error('论点在采纳前被修改，建议已过期，请重新巡检')
      }
      resolved = await resolveAgentAction(action.id, 'confirm', userId)
    }
    if (!resolved || resolved.status !== 'confirmed') {
      throw new Error(resolved?.errorMessage || '采纳失败，请稍后重试')
    }
    await markThesisAuditApplied(id, action.id)
    return { auditId: id, thesisId: audit.thesisId, action: resolved, alreadyApplied: false }
  } finally {
    inFlight.delete(id)
  }
}
