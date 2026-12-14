import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { DEFAULT_PAPER_POLICY } from '../lib/paper/policy'

/**
 * 并发状态迁移：同一委托的确认/撤销/结算、同一实验的暂停与确认并发执行时，
 * 靠事务内守卫（WHERE status = ...）保证只有一方成功，状态、预占、现金与流水一致。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-concurrency-test-'))
const D1 = '2026-11-24'
const D2 = '2026-11-25'
const SYMBOL = '600000.SH'
const INITIAL = 50_000_000
const now = '2026-11-23T08:00:00.000Z'
const RESERVE = 1_010_000

let ctx: {
  db: any
  repo: typeof import('../lib/paper/repo')
  orders: typeof import('../lib/paper/orders')
  experiment: typeof import('../lib/paper/experiment')
}

interface Seeded {
  experimentId: string
  userId: string
  shadowId: string
  tag: string
}

async function seedGlobals(db: any) {
  const dates: string[] = []
  const cursor = new Date(`${D1}T00:00:00Z`)
  cursor.setUTCDate(cursor.getUTCDate() - 1)
  while (dates.length < 90) {
    const dow = cursor.getUTCDay()
    if (dow !== 0 && dow !== 6) dates.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  dates.reverse()
  for (const date of dates) {
    await db.execute({
      sql: `INSERT OR IGNORE INTO trading_calendar (trade_date, is_open, source_id, updated_at)
            VALUES (?, 1, 'test', ?)`,
      args: [date, now],
    })
  }
  for (const date of dates.slice(-25)) {
    await db.execute({
      sql: `INSERT INTO market_bars
        (code, trade_date, open, high, low, close, volume, amount, adj_factor, adjust_type, source_id, fetched_at, is_demo)
        VALUES (?, ?, 100, 100, 100, 100, 1000000, 500000000, 1, 'raw', 'test', ?, 0)`,
      args: [SYMBOL, date, now],
    })
  }
  await db.execute({
    sql: `INSERT INTO paper_symbol_meta
      (symbol_code, valid_from, valid_to, name, exchange, board, industry_code, industry_name,
       is_st, lot_size, limit_pct_bp, no_price_limit, listed_at, delisted_at, source_id, meta_hash)
      VALUES (?, '2020-01-01', NULL, '浦发银行', 'SH', 'main_sh', '801780', '银行',
        0, 100, 1000, 0, '1999-11-10', NULL, 'test', 'mh-conc')`,
    args: [SYMBOL],
  })
  for (const [tradeDate, openYuan, closeYuan] of [[D1, 100, 100], [D2, 101, 101]] as const) {
    await db.execute({
      sql: `INSERT OR IGNORE INTO trading_calendar (trade_date, is_open, source_id, updated_at)
            VALUES (?, 1, 'test', ?)`,
      args: [tradeDate, now],
    })
    await db.execute({
      sql: `INSERT INTO market_bars
        (code, trade_date, open, high, low, close, volume, amount, adj_factor, adjust_type, source_id, fetched_at, is_demo)
        VALUES (?, ?, ?, ?, ?, ?, 1000000, 500000000, 1, 'raw', 'test', ?, 0)`,
      args: [SYMBOL, tradeDate, openYuan, openYuan, openYuan, closeYuan, now],
    })
    await db.execute({
      sql: `INSERT INTO paper_limit_price_daily
        (symbol_code, trade_date, limit_up_cents, limit_down_cents, source_id, fetched_at)
        VALUES (?, ?, ?, ?, 'test', ?)`,
      args: [SYMBOL, tradeDate, Math.round(openYuan * 100) + 1000, Math.round(openYuan * 100) - 1000, now],
    })
    await db.execute({
      sql: `INSERT INTO paper_market_status_daily
        (symbol_code, trade_date, is_suspended, is_st, status_source, fetched_at)
        VALUES (?, ?, 0, 0, 'test', ?)`,
      args: [SYMBOL, tradeDate, now],
    })
  }
}

async function setupExperiment(tag: string): Promise<Seeded> {
  const { db, repo } = ctx
  const created = await repo.createPaperExperiment({
    name: `并发-${tag}`,
    protocolVersion: 'v1',
    benchmarkCode: 'H00300',
    initialCashCents: INITIAL,
    policy: DEFAULT_PAPER_POLICY,
    startedAt: now,
    now,
  })
  const experimentId = created.experiment.id as string
  const userId = created.accounts.find((a: any) => a.kind === 'user').id as string
  const shadowId = created.accounts.find((a: any) => a.kind === 'shadow').id as string
  await db.execute({
    sql: `INSERT INTO paper_snapshots
      (id, experiment_id, as_of, trade_date, universe_json, dataset_version, source_manifest_json,
       quality_json, facts_json, content_hash, is_demo, created_at)
      VALUES (?, ?, ?, ?, '[]', 'v1', '{}', '{}', '{}', 'sha', 0, ?)`,
    args: [`snap-${tag}`, experimentId, now, D1, now],
  })
  for (const accountId of [userId, shadowId]) {
    await repo.recordPaperNav({
      accountId,
      tradeDate: D1,
      cashCents: INITIAL,
      marketValueCents: 0,
      totalEquityCents: INITIAL,
      now,
    })
  }
  const seeded = { experimentId, userId, shadowId, tag }
  activeSeeds.push(seeded)
  return seeded
}

async function seedCard(seeded: Seeded, cardId: string, tradeDate = D1, status = 'active') {
  await ctx.db.execute({
    sql: `INSERT INTO paper_decision_cards
      (id, experiment_id, card_version, trade_date, symbol_code, snapshot_id, policy_version, status,
       stance, horizon, thesis, trigger_basis, stop_price_cents, max_loss_cents, max_position_pct_bp,
       confidence_score, confidence_inputs_json, evidence_json, counter_evidence_json, invalidation,
       expires_at, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'candidate', 'swing', '测试论点', 'open_auction',
       9500, 200000, 2000, 60, '{}', '[]', '[]', '跌破止损', ?, ?, ?)`,
    args: [cardId, seeded.experimentId, tradeDate, SYMBOL, `snap-${seeded.tag}`,
      DEFAULT_PAPER_POLICY.version, status, `${tradeDate}T16:30:00.000Z`, now, now],
  })
}

function buyInput(seeded: Seeded, cardId: string, overrides: Record<string, unknown> = {}) {
  return {
    accountId: seeded.userId,
    cardId,
    cardVersion: 1,
    symbolCode: SYMBOL,
    side: 'buy' as const,
    orderType: 'open_market' as const,
    qty: 100,
    clientRequestId: `req-${cardId}`,
    idempotencyKey: `idem-${cardId}`,
    requestHash: `hash-${cardId}`,
    targetTradeDate: D1,
    reservations: [{ kind: 'cash' as const, amountCents: RESERVE }],
    confirmedAt: `${D1}T08:40:00+08:00`,
    ...overrides,
  }
}

async function orderStatus(orderId: string): Promise<string> {
  const r = await ctx.db.execute({ sql: 'SELECT status FROM paper_orders WHERE id = ?', args: [orderId] })
  return String(r.rows[0].status)
}

const activeSeeds: Seeded[] = []

afterEach(async () => {
  // 同一库只允许一个未结束的实验；每个用例结束把本轮实验置 closed 以便下个用例新建。
  for (const seeded of activeSeeds.splice(0)) {
    await ctx.db.execute({
      sql: `UPDATE paper_experiments SET status = 'closed' WHERE id = ?`,
      args: [seeded.experimentId],
    })
    await ctx.db.execute({
      sql: `UPDATE paper_accounts SET status = 'closed' WHERE experiment_id = ?`,
      args: [seeded.experimentId],
    })
  }
})

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = path.join(dir, 'concurrency.db')
  vi.resetModules()
  const dbMod = await import('../lib/db')
  const db = await dbMod.getDb()
  const repo = await import('../lib/paper/repo')
  const orders = await import('../lib/paper/orders')
  const experiment = await import('../lib/paper/experiment')
  ctx = { db, repo, orders, experiment }
  await seedGlobals(db)
})

afterAll(async () => {
  await ctx?.db?.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('委托并发', () => {
  it('同一幂等键并发确认只落一笔委托，另一请求按重放返回', async () => {
    const { db, repo, orders } = ctx
    const seeded = await setupExperiment('idem')
    await seedCard(seeded, 'card-idem')

    const input = buyInput(seeded, 'card-idem')
    const [a, b] = await Promise.all([
      orders.confirmPaperOrder(input),
      orders.confirmPaperOrder(input),
    ])
    expect(a.order.id).toBe(b.order.id)
    expect([a.replayed, b.replayed].sort()).toEqual([false, true])

    const rows = await db.execute({
      sql: 'SELECT id FROM paper_orders WHERE account_id = ?',
      args: [seeded.userId],
    })
    expect(rows.rows).toHaveLength(1)
    const reservations = await db.execute({
      sql: 'SELECT status FROM paper_reservations WHERE order_id = ?',
      args: [a.order.id],
    })
    expect(reservations.rows).toHaveLength(1)
    expect(reservations.rows[0].status).toBe('held')
    expect((await repo.getPaperAccount(seeded.userId))?.cashCents).toBe(INITIAL - RESERVE)
  })

  it('并发撤销同一委托只有一次成功，冻结只释放一次', async () => {
    const { db, repo, orders } = ctx
    const seeded = await setupExperiment('cancel2')
    await seedCard(seeded, 'card-cancel2')
    const confirmed = await orders.confirmPaperOrder(buyInput(seeded, 'card-cancel2'))

    const at = `${D1}T08:50:00+08:00`
    const [r1, r2] = await Promise.all([
      orders.cancelPaperOrder({ orderId: confirmed.order.id, now: at }),
      orders.cancelPaperOrder({ orderId: confirmed.order.id, now: at }),
    ])
    expect([r1, r2].filter(Boolean)).toHaveLength(1)
    expect(await orderStatus(confirmed.order.id)).toBe('canceled')
    expect((await repo.getPaperAccount(seeded.userId))?.cashCents).toBe(INITIAL)
    const events = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM paper_order_events
            WHERE order_id = ? AND to_status = 'canceled'`,
      args: [confirmed.order.id],
    })
    expect(Number(events.rows[0].n)).toBe(1)
  })

  it('撤销与结算并发只有一方成功：不会既成交又释放冻结', async () => {
    const { db, orders } = ctx
    const seeded = await setupExperiment('cancelsettle')
    await seedCard(seeded, 'card-cancelsettle')
    const confirmed = await orders.confirmPaperOrder(buyInput(seeded, 'card-cancelsettle'))

    const [canceled, settled] = await Promise.all([
      orders.cancelPaperOrder({ orderId: confirmed.order.id, now: `${D1}T08:55:00+08:00` }),
      orders.settlePaperOrder({ orderId: confirmed.order.id, settledAt: `${D1}T16:20:05+08:00` }),
    ])
    expect(canceled).toBe(!settled.applied)
    const finalStatus = await orderStatus(confirmed.order.id)
    const fills = await db.execute({
      sql: 'SELECT id FROM paper_fills WHERE order_id = ?',
      args: [confirmed.order.id],
    })
    const reservation = await db.execute({
      sql: 'SELECT status FROM paper_reservations WHERE order_id = ?',
      args: [confirmed.order.id],
    })
    if (canceled) {
      expect(finalStatus).toBe('canceled')
      expect(fills.rows).toHaveLength(0)
      expect(reservation.rows[0].status).toBe('released')
      expect(['NOT_PENDING', 'STATE_CHANGED']).toContain(settled.reason)
    } else {
      expect(settled.applied).toBe(true)
      expect(finalStatus).toBe('filled')
      expect(fills.rows).toHaveLength(1)
      expect(reservation.rows[0].status).toBe('consumed')
    }
  })

  it('确认与暂停并发：暂停提交后不留下可执行的 confirmed 委托', async () => {
    const { db, repo, orders, experiment } = ctx
    const seeded = await setupExperiment('confirmpause')
    await seedCard(seeded, 'card-confirmpause')

    const [confirmRes, pauseRes] = await Promise.allSettled([
      orders.confirmPaperOrder(buyInput(seeded, 'card-confirmpause')),
      experiment.pausePaperExperiment({
        experimentId: seeded.experimentId,
        reason: '并发暂停',
        now: `${D1}T08:50:00+08:00`,
      }),
    ])
    expect(pauseRes.status).toBe('fulfilled')
    const exp = await repo.getPaperExperiment(seeded.experimentId)
    expect(exp?.status).toBe('paused')
    const accounts = await repo.listPaperAccounts(seeded.experimentId)
    expect(accounts.every((a: any) => a.status === 'paused')).toBe(true)

    const ordersRows = await db.execute({
      sql: `SELECT id, status FROM paper_orders WHERE experiment_id = ?`,
      args: [seeded.experimentId],
    })
    expect(ordersRows.rows.filter((row: any) => row.status === 'confirmed')).toEqual([])

    if (confirmRes.status === 'fulfilled') {
      const orderId = confirmRes.value.order.id as string
      expect(await orderStatus(orderId)).toBe('canceled')
      const reservation = await db.execute({
        sql: 'SELECT status FROM paper_reservations WHERE order_id = ?',
        args: [orderId],
      })
      expect(reservation.rows[0].status).toBe('released')
      expect((await repo.getPaperAccount(seeded.userId))?.cashCents).toBe(INITIAL)
      const card = await orders.getPaperCard('card-confirmpause')
      expect(card?.status).not.toBe('confirmed')
    } else {
      expect(confirmRes.reason).toMatchObject({ code: 'INVALID_STATE' })
      expect(ordersRows.rows).toHaveLength(0)
      expect((await repo.getPaperAccount(seeded.userId))?.cashCents).toBe(INITIAL)
    }
  })
})

describe('暂停并发与冻结单结算', () => {
  it('并发暂停同一实验只有一次成功', async () => {
    const { experiment, repo } = ctx
    const seeded = await setupExperiment('pause2')
    const results = await Promise.allSettled([
      experiment.pausePaperExperiment({
        experimentId: seeded.experimentId,
        reason: '原因 A',
        now: `${D1}T09:00:00+08:00`,
      }),
      experiment.pausePaperExperiment({
        experimentId: seeded.experimentId,
        reason: '原因 B',
        now: `${D1}T09:00:01+08:00`,
      }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    expect(fulfilled).toHaveLength(1)
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toMatchObject({ code: 'INVALID_STATE' })
    expect((await repo.getPaperExperiment(seeded.experimentId))?.status).toBe('paused')
  })

  it('冻结后暂停：委托保持 settlement_pending，16:20 仍按开盘价结算', async () => {
    const { db, repo, orders, experiment } = ctx
    const seeded = await setupExperiment('frozenpause')
    await seedCard(seeded, 'card-frozenpause')
    const confirmed = await orders.confirmPaperOrder(buyInput(seeded, 'card-frozenpause'))

    const frozen = await orders.freezePaperOrders({
      experimentId: seeded.experimentId,
      tradeDate: D1,
      at: `${D1}T09:15:00+08:00`,
    })
    expect(frozen).toBe(1)

    const paused = await experiment.pausePaperExperiment({
      experimentId: seeded.experimentId,
      reason: '冻结后暂停',
      now: `${D1}T10:00:00+08:00`,
    })
    expect(paused.status).toBe('paused')
    expect(paused.canceledOrders).toEqual([])
    expect(await orderStatus(confirmed.order.id)).toBe('settlement_pending')

    const result = await orders.settlePaperOrder({
      orderId: confirmed.order.id,
      settledAt: `${D1}T16:20:05+08:00`,
    })
    expect(result.applied).toBe(true)
    expect(result.decision).toMatchObject({ outcome: 'fill', nextOrderStatus: 'filled', nextCardStatus: 'executed' })
    expect(await orderStatus(confirmed.order.id)).toBe('filled')
    const fills = await db.execute({
      sql: 'SELECT id FROM paper_fills WHERE order_id = ?',
      args: [confirmed.order.id],
    })
    expect(fills.rows).toHaveLength(1)
  })
})
