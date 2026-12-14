import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { isChinaMarketOpen } from '../lib/china-calendar'
import { CONSERVATIVE_PAPER_POLICY, DEFAULT_PAPER_POLICY } from '../lib/paper/policy'
import { PAPER_CONSENT_VERSION } from '../lib/paper/consent'

/**
 * 授权 / 暂停 / 恢复 / 重置 的 API 验收测试：Origin、同意版本、档位锁定、
 * 暂停撤单与吊销授权、恢复即重新授权、重置的未结束委托门槛与旧实验只读保留。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-acceptance-test-'))
const SHANGHAI_TODAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
const PAST_DAY = '2026-06-01'
const SYMBOL = '600000.SH'
const INITIAL = 20_000_000
const now = new Date().toISOString()

let db: any
let repo: typeof import('../lib/paper/repo')
let handlers: {
  experiments: (req: any, res: any) => Promise<void>
  reset: (req: any, res: any) => Promise<void>
  authorizations: (req: any, res: any) => Promise<void>
  pause: (req: any, res: any) => Promise<void>
  resume: (req: any, res: any) => Promise<void>
}
let experimentId = ''
let userId = ''
let D1 = ''

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

async function nextOpenDate(after: string): Promise<string> {
  let cursor = addDays(after, 1)
  for (let i = 0; i < 30; i += 1) {
    if (await isChinaMarketOpen(cursor, { allowNetwork: false })) return cursor
    cursor = addDays(cursor, 1)
  }
  return addDays(after, 1)
}

function makeReq(input: {
  method?: string
  query?: Record<string, string>
  body?: unknown
  origin?: string | null
} = {}): any {
  const headers: Record<string, string> = { host: 'localhost:3000' }
  if (input.origin !== null) headers.origin = input.origin ?? 'http://localhost:3000'
  return { method: input.method ?? 'POST', query: input.query ?? {}, body: input.body, headers }
}

function makeRes(): { res: any; out: { status: number; body: any; headers: Record<string, string> } } {
  const out = { status: 0, body: null as any, headers: {} as Record<string, string> }
  const res: any = {
    setHeader(key: string, value: string) { out.headers[key] = value; return res },
    status(code: number) { out.status = code; return res },
    json(body: any) { out.body = body; return res },
  }
  return { res, out }
}

async function call(handler: (req: any, res: any) => Promise<void>, req: any) {
  const { res, out } = makeRes()
  await handler(req, res)
  return out
}

function post(handler: (req: any, res: any) => Promise<void>, body: unknown, extra: Record<string, unknown> = {}) {
  return call(handler, makeReq({ method: 'POST', body, ...extra }))
}

async function seedCard(id: string, expId: string, tradeDate: string, status: string, snapshotId = 'snap-acc') {
  await db.execute({
    sql: `INSERT INTO paper_decision_cards
      (id, experiment_id, card_version, trade_date, symbol_code, snapshot_id, policy_version, status,
       stance, horizon, thesis, trigger_basis, stop_price_cents, max_loss_cents, max_position_pct_bp,
       confidence_score, confidence_inputs_json, evidence_json, counter_evidence_json, invalidation,
       expires_at, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'candidate', 'swing', '验收测试', 'open_auction',
       9500, 200000, 2000, 60, '{}', '[]', '[]', '跌破止损', ?, ?, ?)`,
    args: [id, expId, tradeDate, SYMBOL, snapshotId, CONSERVATIVE_PAPER_POLICY.version,
      status, `${tradeDate}T16:30:00.000Z`, now, now],
  })
}

async function seedConfirmedOrder(id: string, expId: string, accountId: string, cardId: string, tradeDate: string) {
  await db.execute({
    sql: `INSERT INTO paper_orders
      (id, experiment_id, account_id, card_id, card_version, actor, symbol_code, side, order_type,
       qty, status, client_request_id, idempotency_key, request_hash, target_trade_date,
       is_demo, confirmed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 'user', ?, 'buy', 'open_market', 100, 'confirmed',
        ?, ?, ?, ?, 0, ?, ?, ?)`,
    args: [id, expId, accountId, cardId, SYMBOL, `req-${id}`, `idem-${id}`, `hash-${id}`, tradeDate, now, now, now],
  })
  await db.execute({
    sql: `INSERT INTO paper_reservations
      (id, account_id, order_id, kind, amount_cents, qty, status, created_at)
      VALUES (?, ?, ?, 'cash', 1010000, 0, 'held', ?)`,
    args: [`res-${id}-cash`, accountId, id, now],
  })
}

async function orderStatus(orderId: string): Promise<string> {
  const r = await db.execute({ sql: 'SELECT status FROM paper_orders WHERE id = ?', args: [orderId] })
  return String(r.rows[0].status)
}

async function cardStatus(cardId: string): Promise<string> {
  const r = await db.execute({ sql: 'SELECT status FROM paper_decision_cards WHERE id = ?', args: [cardId] })
  return String(r.rows[0].status)
}

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = path.join(dir, 'acceptance.db')
  vi.resetModules()
  const dbMod = await import('../lib/db')
  db = await dbMod.getDb()
  repo = await import('../lib/paper/repo')
  handlers = {
    experiments: (await import('../pages/api/paper/experiments')).default,
    reset: (await import('../pages/api/paper/experiments/[id]/reset')).default,
    authorizations: (await import('../pages/api/paper/authorizations')).default,
    pause: (await import('../pages/api/paper/auto-trading/pause')).default,
    resume: (await import('../pages/api/paper/auto-trading/resume')).default,
  }
  D1 = await nextOpenDate(SHANGHAI_TODAY)
})

afterAll(async () => {
  await db?.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('创建实验（授权入口）', () => {
  it('校验协议锁定、风险档位、同意版本与同源', async () => {
    const noAuth = await call(handlers.authorizations, makeReq({ method: 'GET' }))
    expect(noAuth.status).toBe(200)
    expect(noAuth.body.data).toMatchObject({ experimentId: null, authorization: null })

    const withProtocol = await post(handlers.experiments, {
      protocol: { rules: { noRealOrders: false } },
      consentVersion: PAPER_CONSENT_VERSION,
    })
    expect(withProtocol.status).toBe(400)
    expect(withProtocol.body.error).toMatchObject({ code: 'INVALID_INPUT', message: '协议由服务端锁定，不能自带' })

    const badTier = await post(handlers.experiments, {
      riskTier: 'aggressive',
      consentVersion: PAPER_CONSENT_VERSION,
    })
    expect(badTier.status).toBe(400)
    expect(badTier.body.error.message).toBe('风险档位只能是 standard 或 conservative')

    const badConsent = await post(handlers.experiments, {
      riskTier: 'conservative',
      consentVersion: 'paper-consent-old',
    })
    expect(badConsent.status).toBe(400)
    expect(badConsent.body.error.message).toBe('授权说明已更新，请刷新页面后重新确认')

    const crossOrigin = await post(handlers.experiments, {
      riskTier: 'conservative',
      consentVersion: PAPER_CONSENT_VERSION,
    }, { origin: 'https://evil.example' })
    expect(crossOrigin.status).toBe(403)
    expect(crossOrigin.body.error.code).toBe('ORIGIN_MISMATCH')

    const stillEmpty = await call(handlers.authorizations, makeReq({ method: 'GET' }))
    expect(stillEmpty.body.data.experimentId).toBeNull()
  })

  it('创建后实验与授权同事务落地，基准固定上证指数', async () => {
    const created = await post(handlers.experiments, {
      name: '验收实验',
      riskTier: 'conservative',
      consentVersion: PAPER_CONSENT_VERSION,
    })
    expect(created.status).toBe(201)
    experimentId = created.body.data.experiment.id
    userId = created.body.data.accounts.find((a: any) => a.kind === 'user').id
    expect(created.body.data.experiment).toMatchObject({
      status: 'active',
      benchmarkCode: '000001.SH',
      policyVersion: CONSERVATIVE_PAPER_POLICY.version,
      initialCashCents: INITIAL,
    })
    expect(created.body.data.accounts).toHaveLength(2)
    expect(created.body.data.policyVersion).toBe(CONSERVATIVE_PAPER_POLICY.version)

    const auth = await call(handlers.authorizations, makeReq({ method: 'GET' }))
    expect(auth.body.data).toMatchObject({ experimentId, status: 'active' })
    expect(auth.body.data.authorization).toMatchObject({
      riskTier: 'conservative',
      consentVersion: PAPER_CONSENT_VERSION,
      principalCents: INITIAL,
      revokedAt: null,
    })

    const dup = await post(handlers.experiments, {
      riskTier: 'conservative',
      consentVersion: PAPER_CONSENT_VERSION,
    })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('INVALID_STATE')
  })
})

describe('暂停 API', () => {
  const cardOpen = 'card-open'
  const cardPast = 'card-past'
  const orderOpen = 'ord-open'
  const orderPast = 'ord-past'

  it('缺原因/跨站被拒；暂停吊销授权、撤销未截止委托、过期开放卡', async () => {
    await db.execute({
      sql: `INSERT INTO paper_snapshots
        (id, experiment_id, as_of, trade_date, universe_json, dataset_version, source_manifest_json,
         quality_json, facts_json, content_hash, is_demo, created_at)
        VALUES ('snap-acc', ?, ?, ?, '[]', 'v1', '{}', '{}', '{}', 'sha', 0, ?)`,
      args: [experimentId, now, D1, now],
    })
    await seedCard(cardOpen, experimentId, D1, 'confirmed')
    await seedCard(cardPast, experimentId, PAST_DAY, 'confirmed')
    await seedConfirmedOrder(orderOpen, experimentId, userId, cardOpen, D1)
    await seedConfirmedOrder(orderPast, experimentId, userId, cardPast, PAST_DAY)

    const noReason = await post(handlers.pause, {})
    expect(noReason.status).toBe(400)
    expect(noReason.body.error).toMatchObject({ code: 'INVALID_INPUT', message: '暂停必须填写原因' })

    const crossOrigin = await post(handlers.pause, { reason: '跨站' }, { origin: 'https://evil.example' })
    expect(crossOrigin.status).toBe(403)

    const paused = await post(handlers.pause, { reason: '验收：暂停' })
    expect(paused.status).toBe(200)
    expect(paused.body.data.experiment).toMatchObject({ status: 'paused', pauseReason: '验收：暂停' })
    expect(paused.body.data.canceledOrders).toEqual([orderOpen])
    expect(paused.body.data.revokedAuthorizations).toBe(1)
    expect(paused.body.data.accounts.every((a: any) => a.status === 'paused')).toBe(true)

    expect(await orderStatus(orderOpen)).toBe('canceled')
    expect(await orderStatus(orderPast)).toBe('confirmed')
    expect(await cardStatus(cardOpen)).toBe('expired')
    // 已过截止的 confirmed 卡对应仍在途的委托，暂停时不改卡状态，留给 16:20 结算。
    expect(await cardStatus(cardPast)).toBe('confirmed')
    const reservation = await db.execute({
      sql: 'SELECT status FROM paper_reservations WHERE order_id = ?',
      args: [orderOpen],
    })
    expect(reservation.rows[0].status).toBe('released')

    const auth = await call(handlers.authorizations, makeReq({ method: 'GET' }))
    expect(auth.body.data.status).toBe('paused')
    expect(auth.body.data.authorization.revokedAt).toBeTruthy()
    expect(await repo.getActivePaperAuthorization(experimentId)).toBeNull()

    const again = await post(handlers.pause, { reason: '再暂停' })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('INVALID_STATE')
  })

  it('暂停中不能直接授权，必须走恢复入口', async () => {
    const denied = await post(handlers.authorizations, {
      experimentId,
      riskTier: 'conservative',
      consentVersion: PAPER_CONSENT_VERSION,
    })
    expect(denied.status).toBe(409)
    expect(denied.body.error).toMatchObject({
      code: 'INVALID_STATE',
      message: '已暂停的实验请通过恢复入口重新授权',
    })
    expect(await repo.getActivePaperAuthorization(experimentId)).toBeNull()
  })
})

describe('恢复 API', () => {
  it('同意版本不符/跨站被拒；恢复即重新授权并保留已暂停的持仓与委托', async () => {
    const badConsent = await post(handlers.resume, { consentVersion: 'stale' })
    expect(badConsent.status).toBe(400)
    expect(badConsent.body.error.message).toBe('授权说明已更新，请刷新页面后重新确认')
    const badOrigin = await post(handlers.resume, { consentVersion: PAPER_CONSENT_VERSION }, { origin: 'https://evil.example' })
    expect(badOrigin.status).toBe(403)

    const resumed = await post(handlers.resume, { consentVersion: PAPER_CONSENT_VERSION })
    expect(resumed.status).toBe(200)
    expect(resumed.body.data.experiment.status).toBe('active')
    expect(resumed.body.data.accounts.every((a: any) => a.status === 'active')).toBe(true)

    const auth = await call(handlers.authorizations, makeReq({ method: 'GET' }))
    expect(auth.body.data.status).toBe('active')
    expect(auth.body.data.authorization).toMatchObject({
      riskTier: 'conservative',
      revokedAt: null,
      policyVersion: CONSERVATIVE_PAPER_POLICY.version,
    })
    const active = await repo.getActivePaperAuthorization(experimentId)
    expect(active?.id).toBe(auth.body.data.authorization.id)
    const allAuths = await db.execute({
      sql: 'SELECT COUNT(*) AS n FROM paper_authorizations WHERE experiment_id = ?',
      args: [experimentId],
    })
    expect(Number(allAuths.rows[0].n)).toBe(2)
  })

  it('进行中续授权幂等且拒绝换档位', async () => {
    const existing = await repo.getActivePaperAuthorization(experimentId)
    const mismatch = await post(handlers.authorizations, {
      experimentId,
      riskTier: 'standard',
      consentVersion: PAPER_CONSENT_VERSION,
    })
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.message).toBe('更换风险档位需重置账户后重新授权')

    const idempotent = await post(handlers.authorizations, {
      experimentId,
      riskTier: 'conservative',
      consentVersion: PAPER_CONSENT_VERSION,
    })
    expect(idempotent.status).toBe(201)
    expect(idempotent.body.data.authorization.id).toBe(existing?.id)
  })
})

describe('重置 API', () => {
  it('缺少 id、非法档位、错误同意版本被拒', async () => {
    const missingId = await call(handlers.reset, makeReq({ method: 'POST', query: {}, body: { consentVersion: PAPER_CONSENT_VERSION } }))
    expect(missingId.status).toBe(400)
    expect(missingId.body.error.message).toBe('缺少实验 id')

    const badTier = await post(handlers.reset, {
      riskTier: 'aggressive',
      consentVersion: PAPER_CONSENT_VERSION,
    }, { query: { id: experimentId } })
    expect(badTier.status).toBe(400)
    expect(badTier.body.error.message).toBe('风险档位只能是 standard 或 conservative')

    const badConsent = await post(handlers.reset, { consentVersion: 'stale' }, { query: { id: experimentId } })
    expect(badConsent.status).toBe(400)
    expect(badConsent.body.error.message).toBe('授权说明已更新，请刷新页面后重新确认')
  })

  it('仍有未结束委托时拒绝重置；清理后可重置并原子创建新档位实验', async () => {
    await seedCard('card-reset', experimentId, D1, 'confirmed')
    await seedConfirmedOrder('ord-reset', experimentId, userId, 'card-reset', D1)
    const blocked = await post(handlers.reset, { consentVersion: PAPER_CONSENT_VERSION }, { query: { id: experimentId } })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error).toMatchObject({
      code: 'INVALID_STATE',
      message: '仍有未结束的委托，请先撤销或等待结算后再重置',
    })

    await db.execute("UPDATE paper_orders SET status = 'canceled' WHERE id IN ('ord-reset', 'ord-past')")
    await db.execute("UPDATE paper_decision_cards SET status = 'active' WHERE id = 'card-reset'")
    const reset = await post(handlers.reset, {
      name: '验收实验-v2',
      initialCashCents: 30_000_000,
      riskTier: 'standard',
      consentVersion: PAPER_CONSENT_VERSION,
    }, { query: { id: experimentId } })
    expect(reset.status).toBe(200)
    const previous = reset.body.data.previous
    const created = reset.body.data.created
    expect(previous).toMatchObject({ id: experimentId, status: 'closed' })
    expect(created.experiment).toMatchObject({
      name: '验收实验-v2',
      status: 'active',
      initialCashCents: 30_000_000,
      policyVersion: DEFAULT_PAPER_POLICY.version,
      resetOf: experimentId,
    })
    expect(created.experiment.id).not.toBe(experimentId)
    expect(created.policyVersion).toBe(DEFAULT_PAPER_POLICY.version)
    expect(created.accounts.every((a: any) => a.status === 'active')).toBe(true)
    expect(reset.body.data.openCardsExpired).toBeGreaterThanOrEqual(1)
    expect(await cardStatus('card-reset')).toBe('expired')

    const oldAccounts = await db.execute({
      sql: 'SELECT status FROM paper_accounts WHERE experiment_id = ?',
      args: [experimentId],
    })
    expect(oldAccounts.rows.every((row: any) => row.status === 'closed')).toBe(true)

    const auth = await call(handlers.authorizations, makeReq({ method: 'GET' }))
    expect(auth.body.data.experimentId).toBe(created.experiment.id)
    expect(auth.body.data.authorization).toMatchObject({
      riskTier: 'standard',
      principalCents: 30_000_000,
      revokedAt: null,
    })
    expect(await repo.getActivePaperAuthorization(experimentId)).toBeNull()

    const closedReset = await post(handlers.reset, { consentVersion: PAPER_CONSENT_VERSION }, { query: { id: experimentId } })
    expect(closedReset.status).toBe(409)
    expect(closedReset.body.error).toMatchObject({
      code: 'INVALID_STATE',
      message: '只有进行中或已暂停的实验可以重置',
    })
  })
})
