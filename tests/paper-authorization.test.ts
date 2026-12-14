import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { CONSERVATIVE_PAPER_POLICY, DEFAULT_PAPER_POLICY, policyHash } from '../lib/paper/policy'

/**
 * 预授权模型：实验与授权同事务创建；无有效授权时自动流程一律 NO_AUTHORIZATION；
 * 换风险档位只能通过重置，恢复必须重新授权。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-auth-test-'))
const NOW = '2026-06-01T00:00:00.000Z'
const SHANGHAI_TODAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())

let db: any
let repo: typeof import('../lib/paper/repo')
let lifecycle: typeof import('../lib/paper/experiment')
let agent: typeof import('../lib/paper/agent')
let jobs: typeof import('../lib/paper/jobs')
let experimentId = ''

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = path.join(dir, 'auth.db')
  vi.resetModules()
  const dbMod = await import('../lib/db')
  db = await dbMod.getDb()
  repo = await import('../lib/paper/repo')
  lifecycle = await import('../lib/paper/experiment')
  agent = await import('../lib/paper/agent')
  jobs = await import('../lib/paper/jobs')
})

afterAll(async () => {
  await db.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('预授权', () => {
  it('基准固定为上证指数，其他代码直接拒绝', async () => {
    await expect(lifecycle.createDefaultPaperExperiment({ benchmarkCode: 'H00300', now: NOW }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('保守档位创建实验时一并锁定政策与授权', async () => {
    const created = await lifecycle.createDefaultPaperExperiment({ riskTier: 'conservative', now: NOW })
    experimentId = created.experiment.id
    expect(created.experiment.policyVersion).toBe(CONSERVATIVE_PAPER_POLICY.version)
    expect(created.experiment.benchmarkCode).toBe('000001.SH')

    const { policy } = await repo.getPaperExperimentPolicy(experimentId)
    expect(policy.risk.maxPositions).toBe(3)
    expect(policy.risk.maxOrdersPerDay).toBe(2)
    const auth = await repo.getActivePaperAuthorization(experimentId)
    expect(auth?.riskTier).toBe('conservative')
    expect(auth?.principalCents).toBe(created.experiment.initialCashCents)
    expect(auth?.policyHash).toBe(policyHash(policy))
    expect(JSON.parse(created.experiment.protocolJson).riskTier).toBe('conservative')
  })

  it('同一实验只允许一条有效授权', async () => {
    const user = (await repo.listPaperAccounts(experimentId)).find((a) => a.kind === 'user')
    await expect(db.execute({
      sql: `INSERT INTO paper_authorizations
        (id, experiment_id, account_id, principal_cents, risk_tier, policy_version,
         policy_hash, consent_version, granted_at, created_at)
        VALUES ('auth-dup', ?, ?, 20000000, 'conservative', ?, 'hash', 'v1', ?, ?)`,
      args: [experimentId, user!.id, CONSERVATIVE_PAPER_POLICY.version, NOW, NOW],
    })).rejects.toThrow(/UNIQUE/i)
  })

  it('无有效授权时 agent 计划与影子执行都跳过', async () => {
    await db.execute({
      sql: 'UPDATE paper_authorizations SET revoked_at = ? WHERE experiment_id = ?',
      args: [NOW, experimentId],
    })
    expect(await repo.getActivePaperAuthorization(experimentId)).toBeNull()

    const plan = await agent.runPaperAgentPlan({ barsDate: SHANGHAI_TODAY })
    expect(plan).toMatchObject({ skipped: true, reason: 'NO_AUTHORIZATION' })
    const shadow = await jobs.runPaperShadowExecution({ tradeDate: SHANGHAI_TODAY })
    expect(shadow).toMatchObject({ skipped: true, reason: 'NO_AUTHORIZATION' })
  })

  it('换档位走重置：新实验按新档位政策与授权', async () => {
    const resetAt = '2026-06-10T00:00:00.000Z'
    const result = await lifecycle.resetPaperExperiment({
      experimentId,
      riskTier: 'standard',
      now: resetAt,
    })
    const next = result.created.experiment
    expect(next.policyVersion).toBe(DEFAULT_PAPER_POLICY.version)
    expect(JSON.parse(next.protocolJson).riskTierChange).toEqual({
      from: 'conservative',
      to: 'standard',
      at: resetAt,
    })
    expect(JSON.parse(next.configJson).riskTier).toBe('standard')

    const auth = await repo.getActivePaperAuthorization(next.id)
    expect(auth?.riskTier).toBe('standard')
    expect(auth?.policyHash).toBe(policyHash(DEFAULT_PAPER_POLICY))

    await expect(lifecycle.grantPaperAuthorization({ experimentId: next.id, riskTier: 'conservative' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})
