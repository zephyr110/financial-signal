import path from 'path'
import os from 'os'
import fs from 'fs'
import { createClient } from '@libsql/client'
import { describe, it, expect, afterAll, vi } from 'vitest'

/**
 * v30 盘中交易迁移：三张外键父表只能重建，验证老库升级后数据、外键、只追加触发器都还在。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-intraday-schema-'))
const now = '2026-12-24T08:00:00.000Z'

async function loadDb(file: string) {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = file
  vi.resetModules()
  return import('../lib/db')
}

const OLD_ORDERS = `CREATE TABLE paper_orders (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES paper_experiments(id),
  account_id TEXT NOT NULL REFERENCES paper_accounts(id),
  card_id TEXT REFERENCES paper_decision_cards(id),
  card_version INTEGER,
  actor TEXT NOT NULL DEFAULT 'user' CHECK (actor IN ('user','shadow')),
  symbol_code TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  order_type TEXT NOT NULL CHECK (order_type IN ('open_market','open_price_condition')),
  qty INTEGER NOT NULL CHECK (qty > 0),
  condition_op TEXT CHECK (condition_op IN ('lte','gte')),
  trigger_price_cents INTEGER CHECK (trigger_price_cents IS NULL OR trigger_price_cents > 0),
  status TEXT NOT NULL CHECK (status IN ('confirmed','settlement_pending','filled','rejected','expired','trigger_not_met','canceled')),
  client_request_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  target_trade_date TEXT NOT NULL,
  off_plan_reason TEXT,
  reject_code TEXT,
  reject_detail TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
  confirmed_at TEXT,
  cutoff_at TEXT,
  settled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (account_id, client_request_id),
  UNIQUE (account_id, idempotency_key),
  CHECK (side = 'sell' OR card_id IS NOT NULL)
)`

const OLD_FILLS = `CREATE TABLE paper_fills (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES paper_orders(id),
  experiment_id TEXT NOT NULL REFERENCES paper_experiments(id),
  account_id TEXT NOT NULL REFERENCES paper_accounts(id),
  symbol_code TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  qty INTEGER NOT NULL CHECK (qty > 0),
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  gross_cents INTEGER NOT NULL CHECK (gross_cents > 0),
  commission_cents INTEGER NOT NULL DEFAULT 0 CHECK (commission_cents >= 0),
  stamp_tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (stamp_tax_cents >= 0),
  transfer_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (transfer_fee_cents >= 0),
  slippage_cents INTEGER NOT NULL DEFAULT 0 CHECK (slippage_cents >= 0),
  total_fees_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_fees_cents >= 0),
  trade_date TEXT NOT NULL,
  trade_time TEXT NOT NULL,
  settled_at TEXT NOT NULL,
  price_basis TEXT NOT NULL CHECK (price_basis IN ('official_daily_open','manual')),
  price_source_id TEXT NOT NULL,
  bar_fetched_at TEXT,
  bar_hash TEXT,
  snapshot_id TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
  created_at TEXT NOT NULL
)`

const OLD_RUNS = `CREATE TABLE paper_agent_runs (
  id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES paper_experiments(id),
  account_id TEXT NOT NULL REFERENCES paper_accounts(id),
  bars_date TEXT NOT NULL,
  plan_trade_date TEXT NOT NULL,
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('scheduled','manual','retry')),
  status TEXT NOT NULL CHECK (status IN ('planning','planned','partial','executed','failed','skipped')),
  model TEXT,
  prompt_version TEXT NOT NULL,
  input_json TEXT NOT NULL,
  raw_response TEXT,
  market_view TEXT,
  review TEXT,
  decisions_json TEXT NOT NULL DEFAULT '[]',
  usage_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (experiment_id, bars_date)
)`

describe('paper schema v30 intraday rebuild', () => {
  it('老库升级保留存量数据与子表，并放宽盘中委托/快照成交/运行槽位约束', async () => {
    const file = path.join(dir, 'upgrade.db')
    const { getDb } = await loadDb(file)
    const first = await getDb()
    first.close()

    // 退回 v29 形态：三张表换回旧 DDL，写入存量数据，去掉版本记录让迁移重跑。
    const raw = createClient({ url: `file:${file}` })
    await raw.execute('PRAGMA foreign_keys = OFF')
    await raw.executeMultiple(`
      DROP TABLE paper_fills;
      DROP TABLE paper_orders;
      DROP TABLE paper_agent_runs;
    `)
    await raw.execute(OLD_ORDERS)
    await raw.execute(OLD_FILLS)
    await raw.execute(OLD_RUNS)
    await raw.executeMultiple(`
      CREATE INDEX idx_paper_orders_account ON paper_orders(account_id, target_trade_date, status);
      CREATE INDEX idx_paper_orders_card ON paper_orders(card_id, status);
      CREATE INDEX idx_paper_fills_account ON paper_fills(account_id, trade_date, symbol_code);
      CREATE TRIGGER paper_fills_no_update BEFORE UPDATE ON paper_fills
        BEGIN SELECT RAISE(ABORT, 'paper_fills is append-only'); END;
      CREATE TRIGGER paper_fills_no_delete BEFORE DELETE ON paper_fills
        BEGIN SELECT RAISE(ABORT, 'paper_fills is append-only'); END;
      CREATE INDEX idx_paper_agent_runs_experiment ON paper_agent_runs(experiment_id, bars_date DESC);
    `)
    await raw.execute({
      sql: `INSERT INTO paper_policy_versions (version, policy_json, policy_hash, is_active, created_at)
            VALUES ('p-old', '{}', 'hash-old', 1, ?)`,
      args: [now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_experiments
        (id, name, protocol_version, policy_version, benchmark_code, initial_cash_cents, status, created_at, updated_at)
        VALUES ('e-old', 'demo', 'v1', 'p-old', '000001.SH', 1000000, 'active', ?, ?)`,
      args: [now, now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_accounts
        (id, experiment_id, kind, name, initial_cash_cents, cash_cents, status, created_at)
        VALUES ('a-old', 'e-old', 'user', '旧账户', 1000000, 1000000, 'active', ?)`,
      args: [now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_orders
        (id, experiment_id, account_id, symbol_code, side, order_type, qty, status,
         client_request_id, idempotency_key, request_hash, target_trade_date, created_at, updated_at)
        VALUES ('o-old', 'e-old', 'a-old', '600519.SH', 'sell', 'open_market', 100, 'filled',
         'req-old', 'idem-old', 'h-old', '2026-12-24', ?, ?)`,
      args: [now, now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_order_events (order_id, seq, event_type, from_status, to_status, payload_json, created_at)
            VALUES ('o-old', 1, 'confirmed', NULL, 'confirmed', '{}', ?)`,
      args: [now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_fills
        (id, order_id, experiment_id, account_id, symbol_code, side, qty, price_cents,
         gross_cents, trade_date, trade_time, settled_at, price_basis, price_source_id, created_at)
        VALUES ('f-old', 'o-old', 'e-old', 'a-old', '600519.SH', 'sell', 100, 1000,
         100000, '2026-12-24', '09:25', ?, 'official_daily_open', 'src', ?)`,
      args: [now, now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_tax_lots
        (id, account_id, symbol_code, open_fill_id, open_date, qty, cost_total_cents, created_at)
        VALUES ('lot-old', 'a-old', '600519.SH', 'f-old', '2026-12-24', 100, 100000, ?)`,
      args: [now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_agent_runs
        (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status,
         prompt_version, input_json, created_at)
        VALUES ('arun-old', 'e-old', 'a-old', '2026-12-23', '2026-12-24', 'scheduled', 'planned',
         'paper-agent-v6', '{}', ?)`,
      args: [now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_agent_decisions
        (id, run_id, experiment_id, account_id, seq, symbol_code, action, conviction, thesis,
         invalidation, status, decided_for_date, created_at, updated_at)
        VALUES ('adec-old', 'arun-old', 'e-old', 'a-old', 1, '600519.SH', 'hold', 50, 'tesis',
         'inv', 'noted', '2026-12-24', ?, ?)`,
      args: [now, now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_agent_attempts (run_id, attempt_no, raw_response, created_at)
            VALUES ('arun-old', 1, '{}', ?)`,
      args: [now],
    })
    await raw.execute({
      sql: `INSERT INTO paper_agent_events (run_id, kind, message, created_at)
            VALUES ('arun-old', 'planned', '计划完成', ?)`,
      args: [now],
    })
    // 旧约束先确认生效：无卡买单被拒、盘中成交口径被拒。
    await expect(raw.execute({
      sql: `INSERT INTO paper_orders
        (id, experiment_id, account_id, symbol_code, side, order_type, qty, status,
         client_request_id, idempotency_key, request_hash, target_trade_date, created_at, updated_at)
        VALUES ('o-bad', 'e-old', 'a-old', '600519.SH', 'buy', 'open_market', 100, 'confirmed',
         'req-bad', 'idem-bad', 'h-bad', '2026-12-24', ?, ?)`,
      args: [now, now],
    })).rejects.toThrow(/CHECK/i)
    await raw.execute('DELETE FROM schema_migrations WHERE version = 30')
    raw.close()

    const reloaded = await loadDb(file)
    const db = await reloaded.getDb()

    const version = await db.execute({ sql: 'SELECT MAX(version) AS v FROM schema_migrations', args: [] })
    expect(Number(version.rows[0].v)).toBe(30)

    const order = await db.execute({ sql: "SELECT * FROM paper_orders WHERE id = 'o-old'", args: [] })
    expect(order.rows).toHaveLength(1)
    expect(String(order.rows[0].order_type)).toBe('open_market')
    const fill = await db.execute({ sql: "SELECT * FROM paper_fills WHERE id = 'f-old'", args: [] })
    expect(fill.rows).toHaveLength(1)
    expect(fill.rows[0].quote_trade_time).toBeNull()
    expect(fill.rows[0].quote_source_id).toBeNull()
    expect(fill.rows[0].quote_delay_seconds).toBeNull()
    const run = await db.execute({ sql: "SELECT * FROM paper_agent_runs WHERE id = 'arun-old'", args: [] })
    expect(String(run.rows[0].run_kind)).toBe('close_plan')
    expect(String(run.rows[0].slot)).toBe('')

    // 子表仍在且外键校验通过
    const lot = await db.execute({ sql: "SELECT COUNT(*) AS n FROM paper_tax_lots WHERE id = 'lot-old'", args: [] })
    expect(Number(lot.rows[0].n)).toBe(1)
    const events = await db.execute({ sql: "SELECT COUNT(*) AS n FROM paper_order_events WHERE order_id = 'o-old'", args: [] })
    expect(Number(events.rows[0].n)).toBe(1)
    const decisions = await db.execute({ sql: "SELECT COUNT(*) AS n FROM paper_agent_decisions WHERE id = 'adec-old'", args: [] })
    expect(Number(decisions.rows[0].n)).toBe(1)
    const fk = await db.execute({ sql: 'PRAGMA foreign_key_check', args: [] })
    expect(fk.rows).toHaveLength(0)

    // 新口径：盘中市价买单无需决策卡，旧的无卡 open_market 买单仍被拒
    await db.execute({
      sql: `INSERT INTO paper_orders
        (id, experiment_id, account_id, symbol_code, side, order_type, qty, status,
         client_request_id, idempotency_key, request_hash, target_trade_date, created_at, updated_at)
        VALUES ('o-intraday', 'e-old', 'a-old', '600519.SH', 'buy', 'intraday_market', 100, 'filled',
         'req-intraday', 'idem-intraday', 'h-intraday', '2026-12-24', ?, ?)`,
      args: [now, now],
    })
    await expect(db.execute({
      sql: `INSERT INTO paper_orders
        (id, experiment_id, account_id, symbol_code, side, order_type, qty, status,
         client_request_id, idempotency_key, request_hash, target_trade_date, created_at, updated_at)
        VALUES ('o-intraday-2', 'e-old', 'a-old', '600519.SH', 'buy', 'open_market', 100, 'confirmed',
         'req-intraday-2', 'idem-intraday-2', 'h-intraday-2', '2026-12-24', ?, ?)`,
      args: [now, now],
    })).rejects.toThrow(/CHECK/i)

    // 快照成交
    await db.execute({
      sql: `INSERT INTO paper_fills
        (id, order_id, experiment_id, account_id, symbol_code, side, qty, price_cents,
         gross_cents, trade_date, trade_time, settled_at, price_basis, price_source_id,
         quote_trade_time, quote_source_id, quote_delay_seconds, created_at)
        VALUES ('f-intraday', 'o-intraday', 'e-old', 'a-old', '600519.SH', 'buy', 100, 1000,
         100000, '2026-12-24', '10:00', ?, 'intraday_quote', 'eastmoney',
         '2026-12-24T02:00:00.000Z', 'eastmoney', 12, ?)`,
      args: [now, now],
    })
    await expect(db.execute({
      sql: `INSERT INTO paper_fills
        (id, order_id, experiment_id, account_id, symbol_code, side, qty, price_cents,
         gross_cents, trade_date, trade_time, settled_at, price_basis, price_source_id, created_at)
        VALUES ('f-bad', 'o-intraday', 'e-old', 'a-old', '600519.SH', 'buy', 100, 1000,
         100000, '2026-12-24', '10:00', ?, 'mid_quote', 'eastmoney', ?)`,
      args: [now, now],
    })).rejects.toThrow(/CHECK/i)

    // 重建后只追加触发器仍在
    await expect(db.execute({ sql: "UPDATE paper_fills SET price_cents = 1 WHERE id = 'f-old'", args: [] }))
      .rejects.toThrow(/append-only/)
    await expect(db.execute({ sql: "DELETE FROM paper_fills WHERE id = 'f-old'", args: [] }))
      .rejects.toThrow(/append-only/)

    // 同一 (实验, 日期) 可再挂盘中运行，但同槽位不可重复；旧收盘计划唯一性不变
    await db.execute({
      sql: `INSERT INTO paper_agent_runs
        (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status,
         prompt_version, input_json, run_kind, slot, created_at)
        VALUES ('arun-intraday', 'e-old', 'a-old', '2026-12-23', '2026-12-24', 'scheduled', 'executed',
         'paper-agent-v7', '{}', 'intraday', '10:00', ?)`,
      args: [now],
    })
    await expect(db.execute({
      sql: `INSERT INTO paper_agent_runs
        (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status,
         prompt_version, input_json, run_kind, slot, created_at)
        VALUES ('arun-intraday-dup', 'e-old', 'a-old', '2026-12-23', '2026-12-24', 'scheduled', 'executed',
         'paper-agent-v7', '{}', 'intraday', '10:00', ?)`,
      args: [now],
    })).rejects.toThrow(/UNIQUE/i)
    await expect(db.execute({
      sql: `INSERT INTO paper_agent_runs
        (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status,
         prompt_version, input_json, created_at)
        VALUES ('arun-dup', 'e-old', 'a-old', '2026-12-23', '2026-12-24', 'scheduled', 'planned',
         'paper-agent-v6', '{}', ?)`,
      args: [now],
    })).rejects.toThrow(/UNIQUE/i)

    // 外键恢复生效：引用不存在的运行被拒
    await expect(db.execute({
      sql: `INSERT INTO paper_agent_decisions
        (id, run_id, experiment_id, account_id, seq, symbol_code, action, conviction, thesis,
         invalidation, status, decided_for_date, created_at, updated_at)
        VALUES ('adec-bad', 'missing-run', 'e-old', 'a-old', 1, '600519.SH', 'hold', 50, 't',
         'i', 'noted', '2026-12-24', ?, ?)`,
      args: [now, now],
    })).rejects.toThrow(/FOREIGN KEY/i)
  })

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
