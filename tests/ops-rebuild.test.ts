import path from 'path'
import os from 'os'
import fs from 'fs'
import { execFileSync } from 'node:child_process'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { DEFAULT_PAPER_POLICY } from '../lib/paper/policy'

/**
 * paper-rebuild：账本重建比对、偏差停机（LEDGER_MISMATCH + 风控事件 + 审计），
 * 以及 CLI 的退出码与 --json 输出（干净库 0 / 有偏差 1）。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-rebuild-test-'))
const ROOT = path.join(__dirname, '..')
const NOW = '2026-12-14T12:00:00.000Z'
const TRADE_DATE = '2026-12-14'
const INITIAL = 50_000_000

let db: any
let dbFile = ''
let repo: typeof import('../lib/paper/repo')
let rebuild: typeof import('../lib/ops/rebuild')
let experimentId = ''
let userId = ''
let shadowId = ''

function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, DB_BACKEND: 'local' }
  delete env.TURSO_DATABASE_URL
  delete env.TURSO_AUTH_TOKEN
  return env
}

function runCli(dbPath: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      process.execPath,
      ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(ROOT, 'scripts/paper-rebuild.mjs'), '--db', dbPath, '--json'],
      { cwd: ROOT, env: cliEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    return { status: 0, stdout, stderr: '' }
  } catch (err: any) {
    return {
      status: typeof err.status === 'number' ? err.status : -1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    }
  }
}

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  dbFile = path.join(dir, 'rebuild.db')
  process.env.NEWS_DB_PATH = dbFile
  vi.resetModules()
  const dbMod = await import('../lib/db')
  db = await dbMod.getDb()
  repo = await import('../lib/paper/repo')
  rebuild = await import('../lib/ops/rebuild')

  const created = await repo.createPaperExperiment({
    name: '重建校验实验',
    protocolVersion: 'v1',
    benchmarkCode: '000001.SH',
    initialCashCents: INITIAL,
    policy: DEFAULT_PAPER_POLICY,
    startedAt: NOW,
    now: NOW,
  })
  experimentId = created.experiment.id
  userId = created.accounts.find((a: any) => a.kind === 'user').id
  shadowId = created.accounts.find((a: any) => a.kind === 'shadow').id
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('账本重建比对', () => {
  it('流水与物化表一致时返回 ok，不停机', async () => {
    const result = await rebuild.verifyPaperLedgerRebuild({ now: NOW, tradeDate: TRADE_DATE })
    expect(result.ok).toBe(true)
    expect(result.accounts).toBe(2)
    expect(result.driftAccounts).toEqual([])
    expect(result.killSwitched).toEqual([])
    expect(result.checkedAt).toBe(NOW)
    expect(result.tradeDate).toBe(TRADE_DATE)
    expect((await repo.getPaperRiskState(userId)).killSwitch).toBe(false)
    expect((await repo.getPaperRiskState(shadowId)).killSwitch).toBe(false)
  })

  it('物化表被篡改时报告偏差并置 LEDGER_MISMATCH 停机、写风控事件与审计', async () => {
    await db.execute({
      sql: 'UPDATE paper_accounts SET cash_cents = cash_cents + 1 WHERE id = ?',
      args: [userId],
    })
    await db.execute({
      sql: `INSERT INTO paper_positions
        (account_id, symbol_code, total_qty, available_qty, frozen_qty, avg_cost_cents, updated_at)
        VALUES (?, '600000.SH', 100, 100, 0, 1000, ?)`,
      args: [userId, NOW],
    })

    const result = await rebuild.verifyPaperLedgerRebuild({ now: NOW, tradeDate: TRADE_DATE })
    expect(result.ok).toBe(false)
    expect(result.accounts).toBe(2)
    expect(result.killSwitched).toEqual([userId])
    expect(result.driftAccounts).toHaveLength(1)
    const drift = result.driftAccounts[0]
    expect(drift.accountId).toBe(userId)
    expect(drift.kind).toBe('user')
    expect(drift.diffs.some((d) => d.includes('cash_cents'))).toBe(true)
    expect(drift.diffs.some((d) => d.includes('600000.SH'))).toBe(true)

    // 比对只在事务内重算后回滚，不会把篡改回写或“修正”。
    const stored = await db.execute({ sql: 'SELECT cash_cents FROM paper_accounts WHERE id = ?', args: [userId] })
    expect(Number(stored.rows[0].cash_cents)).toBe(INITIAL + 1)

    const risk = await repo.getPaperRiskState(userId)
    expect(risk.killSwitch).toBe(true)
    expect(risk.killReason).toBe('LEDGER_MISMATCH')
    expect((await repo.getPaperRiskState(shadowId)).killSwitch).toBe(false)

    const events = await db.execute({
      sql: `SELECT rule, severity, action, message, data_quality, ref_type
            FROM paper_risk_events WHERE account_id = ? AND rule = 'ledger_rebuild'`,
      args: [userId],
    })
    expect(events.rows).toHaveLength(1)
    expect(events.rows[0]).toMatchObject({
      rule: 'ledger_rebuild',
      severity: 'block',
      action: 'kill_switch',
      data_quality: 'fail',
      ref_type: 'rebuild',
    })
    expect(String(events.rows[0].message)).toContain('cash_cents')

    const audits = await db.execute({
      sql: `SELECT actor, action, entity_type, entity_id, payload_json
            FROM paper_audit_log WHERE action = 'ledger.rebuild_mismatch'`,
      args: [],
    })
    expect(audits.rows).toHaveLength(1)
    expect(audits.rows[0]).toMatchObject({
      actor: 'paper-rebuild',
      action: 'ledger.rebuild_mismatch',
      entity_type: 'paper_account',
      entity_id: userId,
    })
    const payload = JSON.parse(String(audits.rows[0].payload_json))
    expect(payload.tradeDate).toBe(TRADE_DATE)
    expect(payload.diffs.length).toBeGreaterThan(0)
  })
})

describe('paper-rebuild CLI', () => {
  it('空库：--json 输出纯 JSON 且退出码 0', () => {
    const freshDb = path.join(dir, 'fresh.db')
    const result = runCli(freshDb)
    expect(result.status).toBe(0)
    const parsed = JSON.parse(result.stdout)
    expect(parsed).toMatchObject({ ok: true, accounts: 0, driftAccounts: [], killSwitched: [] })
    expect(typeof parsed.checkedAt).toBe('string')
  })

  it('有偏差的库：输出偏差账户并退出码 1，进程能正常关闭写库', async () => {
    await db.close?.()
    const result = runCli(dbFile)
    expect(result.status).toBe(1)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.ok).toBe(false)
    expect(parsed.accounts).toBe(2)
    expect(parsed.killSwitched).toContain(userId)
    expect(parsed.driftAccounts[0].accountId).toBe(userId)
    expect(parsed.driftAccounts[0].diffs.some((d: string) => d.includes('cash_cents'))).toBe(true)
  })
})
