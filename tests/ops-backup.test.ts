import path from 'path'
import os from 'os'
import fs from 'fs'
import crypto from 'crypto'
import { createClient } from '@libsql/client'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { DEFAULT_PAPER_POLICY } from '../lib/paper/policy'
import { opsStepsDue } from '../lib/cockpit/market-hours'

/**
 * 运维链路集成测试：真实 SQLite 备份/脱敏/校验清单/保留期、恢复演练（校验和、
 * 完整性、schema、账本重建比对与偏差检测）、调度器心跳与 dead-man 结算提醒。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-backup-test-'))
const mainDb = path.join(dir, 'main.db')
const backupDir = path.join(dir, 'backups')
const START = '2026-12-10T08:00:00.000Z'

let db: any
let dbMod: typeof import('../lib/db')
let backup: typeof import('../lib/ops/backup')
let health: typeof import('../lib/ops/health')
let repo: typeof import('../lib/paper/repo')

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function remoteEnv(): Record<string, string> {
  return {
    NODE_ENV: 'production',
    VERCEL: '1',
    TURSO_DATABASE_URL: 'libsql://example.turso.io',
    TURSO_AUTH_TOKEN: 'token',
  }
}

beforeAll(async () => {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = mainDb
  process.env.BACKUP_DIR = backupDir
  vi.resetModules()
  dbMod = await import('../lib/db')
  db = await dbMod.getDb()
  backup = await import('../lib/ops/backup')
  health = await import('../lib/ops/health')
  repo = await import('../lib/paper/repo')

  const created = await repo.createPaperExperiment({
    name: '运维测试实验',
    protocolVersion: 'v1',
    benchmarkCode: 'H00300',
    initialCashCents: 50_000_000,
    policy: DEFAULT_PAPER_POLICY,
    startedAt: START,
    now: START,
  })
  expect(created.accounts).toHaveLength(2)

  // 密钥类设置与普通设置混放，备份必须只剔除密钥类。
  for (const [key, value] of [
    ['llm_api_key', 'sk-super-secret'],
    ['tushare_token', 'tushare-secret-token'],
    ['cron_secret', 'cron-secret-value'],
    ['llm_model', 'deepseek-chat'],
    ['llm_base_url', 'https://api.example.com/v1'],
  ]) {
    await db.execute({
      sql: 'INSERT INTO app_settings (key, value) VALUES (?, ?)',
      args: [key, value],
    })
  }
})

afterAll(async () => {
  await db?.close?.()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('运维节奏时间表', () => {
  it('18:05 起排每日备份，18:10 起排月度演练，幂等键按日/月', () => {
    expect(opsStepsDue(new Date('2026-12-14T10:04:59Z'))).toEqual([])
    expect(opsStepsDue(new Date('2026-12-14T10:05:00Z'))).toEqual([
      { type: 'db_backup', period: '2026-12-14', key: 'live-ops:db_backup:2026-12-14' },
    ])
    expect(opsStepsDue(new Date('2026-12-14T10:10:00Z'))).toEqual([
      { type: 'db_backup', period: '2026-12-14', key: 'live-ops:db_backup:2026-12-14' },
      { type: 'db_restore_drill', period: '2026-12', key: 'live-ops:db_restore_drill:2026-12' },
    ])
  })
})

describe('数据库备份', () => {
  it('云端库与内存库直接跳过', async () => {
    expect(await backup.createDbBackup({ env: remoteEnv() })).toEqual({ skipped: true, reason: 'REMOTE_DB' })
    expect(await backup.createDbBackup({
      env: { NODE_ENV: 'test', NEWS_DB_PATH: ':memory:' },
    })).toEqual({ skipped: true, reason: 'MEMORY_DB' })
  })

  it('生成 0600 备份与清单，剔除密钥类设置并保持完整性', async () => {
    const at = new Date('2026-12-14T10:05:00.000Z')
    const result = await backup.createDbBackup({ now: at, reason: 'scheduled' })
    expect(result.skipped).toBe(false)
    if (backup.isOpsSkipped(result)) return
    expect(result.file).toBe('backup-20261214T100500000Z.db')
    expect(result.manifestPath.endsWith('backup-20261214T100500000Z.json')).toBe(true)
    expect(fs.existsSync(result.path)).toBe(true)
    expect(fs.statSync(result.path).mode & 0o777).toBe(0o600)
    expect(fs.statSync(result.manifestPath).mode & 0o777).toBe(0o600)

    const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'))
    expect(manifest).toMatchObject({
      version: 1,
      file: result.file,
      reason: 'scheduled',
      createdAt: at.toISOString(),
      integrity: 'ok',
      schemaVersion: dbMod.LATEST_SCHEMA_VERSION,
    })
    expect(manifest.sha256).toBe(sha256(result.path))
    expect(manifest.bytes).toBe(fs.statSync(result.path).size)
    expect(manifest.redactedSettings.sort()).toEqual(['cron_secret', 'llm_api_key', 'tushare_token'])

    const copy = createClient({ url: `file:${result.path}` })
    try {
      const keys = await copy.execute('SELECT key FROM app_settings ORDER BY key')
      expect(keys.rows.map((row) => String(row.key))).toEqual(['llm_base_url', 'llm_model'])
      const integrity = await copy.execute('PRAGMA integrity_check')
      expect(String(integrity.rows[0][0])).toBe('ok')
      const raw = fs.readFileSync(result.path)
      expect(raw.includes(Buffer.from('sk-super-secret'))).toBe(false)
      expect(raw.includes(Buffer.from('tushare-secret-token'))).toBe(false)
    } finally {
      copy.close()
    }
  })

  it('超过保留期的备份连同清单一起清理，最新一份保留', async () => {
    const oldAt = new Date('2026-10-01T10:05:00.000Z')
    const old = await backup.createDbBackup({ now: oldAt, reason: 'scheduled' })
    expect(old.skipped).toBe(false)
    if (backup.isOpsSkipped(old)) return
    const nextAt = new Date('2026-12-14T10:06:00.000Z')
    const fresh = await backup.createDbBackup({ now: nextAt, reason: 'scheduled' })
    expect(fresh.skipped).toBe(false)
    if (backup.isOpsSkipped(fresh)) return
    expect(fresh.removed).toContain(old.file)
    expect(fs.existsSync(old.path)).toBe(false)
    expect(fs.existsSync(old.manifestPath)).toBe(false)
    expect(fs.existsSync(fresh.path)).toBe(true)
    expect(backup.listBackups(backupDir)[0].createdAt).toBe(nextAt.toISOString())
  })
})

describe('恢复演练', () => {
  it('没有备份时拒绝演练', async () => {
    await expect(backup.runRestoreDrill({ dir: path.join(dir, 'empty') }))
      .rejects.toThrow('尚未生成数据库备份，无法演练')
  })

  it('最新备份校验和/完整性/schema/账本重建全部通过，并写入结果', async () => {
    const at = new Date('2026-12-14T10:15:00.000Z')
    const result = await backup.runRestoreDrill({ now: at })
    expect(result.skipped).toBe(false)
    if (backup.isOpsSkipped(result)) return
    expect(result.ok).toBe(true)
    expect(result.checks.map((check) => check.name)).toEqual(['checksum', 'integrity', 'schema', 'paper_rebuild'])
    expect(result.checks.every((check) => check.pass)).toBe(true)
    expect(result.rebuild.accounts).toBe(2)
    expect(result.rebuild.driftAccounts).toEqual([])
    expect(result.latestReconciliation).toBeNull()
    expect(result.createdAt).toBe(at.toISOString())

    const stored = await backup.readRestoreDrillResult()
    expect(stored?.ok).toBe(true)
    expect(stored?.backup.file).toBe(result.backup.file)
  })

  it('物化表与账本不一致时演练失败并报出偏差账户', async () => {
    const userAccount = await db.execute("SELECT id FROM paper_accounts WHERE kind = 'user' LIMIT 1")
    const accountId = String(userAccount.rows[0].id)
    await db.execute({
      sql: 'UPDATE paper_accounts SET cash_cents = cash_cents + 1 WHERE id = ?',
      args: [accountId],
    })
    await db.execute({
      sql: `INSERT INTO paper_positions
        (account_id, symbol_code, total_qty, available_qty, frozen_qty, avg_cost_cents, updated_at)
        VALUES (?, '600000.SH', 100, 100, 0, 1000, ?)`,
      args: [accountId, START],
    })
    const at = new Date('2026-12-14T11:00:00.000Z')
    const b = await backup.createDbBackup({ now: at, reason: 'manual' })
    expect(b.skipped).toBe(false)
    const result = await backup.runRestoreDrill({ now: at })
    expect(result.skipped).toBe(false)
    if (backup.isOpsSkipped(result)) return
    expect(result.ok).toBe(false)
    const rebuildCheck = result.checks.find((check) => check.name === 'paper_rebuild')
    expect(rebuildCheck?.pass).toBe(false)
    expect(result.rebuild.driftAccounts).toHaveLength(1)
    const userDrift = result.rebuild.driftAccounts.find((item) => item.accountId === accountId)
    expect(userDrift && userDrift.diffs.some((d) => d.includes('cash_cents'))).toBe(true)
    expect(userDrift && userDrift.diffs.some((d) => d.includes('600000.SH'))).toBe(true)
    const stored = await backup.readRestoreDrillResult()
    expect(stored?.ok).toBe(false)
  })

  it('备份文件被改动时校验和不通过，且不打开副本', async () => {
    const latest = backup.latestBackup(backupDir)
    expect(latest).not.toBeNull()
    fs.appendFileSync(path.join(backupDir, latest!.file), Buffer.from('tampered'))
    const result = await backup.runRestoreDrill({ now: new Date('2026-12-14T11:30:00.000Z') })
    expect(result.skipped).toBe(false)
    if (backup.isOpsSkipped(result)) return
    expect(result.ok).toBe(false)
    const checksum = result.checks.find((check) => check.name === 'checksum')
    expect(checksum?.pass).toBe(false)
    expect(result.checks.find((check) => check.name === 'integrity')?.detail).toContain('未打开备份')
    expect(result.rebuild.accounts).toBe(0)
  })
})

describe('调度器心跳与 dead-man', () => {
  it('心跳读写往返', async () => {
    const at = new Date('2026-12-14T10:20:00.000Z')
    await health.writeSchedulerHeartbeat(at)
    const hb = await health.readSchedulerHeartbeat()
    expect(hb?.at).toBe(at.toISOString())
    expect(hb?.pid).toBe(process.pid)
  })

  it('16:40 前不判逾期；16:40 后结算未成功写一次按日期去重的紧急通知', async () => {
    const early = await health.checkPaperSettleDeadman(new Date('2026-12-14T08:39:00.000Z'))
    expect(early).toMatchObject({ checked: false, reason: 'BEFORE_DEADLINE', notified: false })

    const late = await health.checkPaperSettleDeadman(new Date('2026-12-14T08:45:00.000Z'))
    expect(late).toMatchObject({ checked: true, date: '2026-12-14', settled: false, notified: true })
    expect(late.status).toBeNull()

    const again = await health.checkPaperSettleDeadman(new Date('2026-12-14T08:55:00.000Z'))
    expect(again.notified).toBe(true)
    const rows = await db.execute("SELECT id, kind, severity, deep_link FROM notifications WHERE id = 'paper-deadman-settle:2026-12-14'")
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0]).toMatchObject({ kind: 'paper_settle_overdue', severity: 'critical', deep_link: '/tasks' })
  })

  it('结算任务成功时不发通知', async () => {
    await db.execute({
      sql: `INSERT INTO tasks
        (id, type, params_json, status, progress, step, idempotency_key, attempts, model, cost_micros, created_at, lane)
        VALUES ('task-settle-1', 'paper_settle', '{}', 'succeeded', 100, '完成', ?, 1, 'deterministic', 0, ?, 'core')`,
      args: ['live-paper:paper_settle:2026-12-15', START],
    })
    const result = await health.checkPaperSettleDeadman(new Date('2026-12-15T08:45:00.000Z'))
    expect(result).toMatchObject({ checked: true, date: '2026-12-15', settled: true, notified: false })
    const rows = await db.execute("SELECT id FROM notifications WHERE id = 'paper-deadman-settle:2026-12-15'")
    expect(rows.rows).toHaveLength(0)
  })

  it('数据健康汇总带出备份、演练、心跳与 dead-man 状态', async () => {
    const now = new Date('2026-12-14T10:30:00.000Z')
    const data = await health.buildPaperDataHealth(now)
    expect(data.scheduler.heartbeat?.at).toBe('2026-12-14T10:20:00.000Z')
    expect(data.scheduler.status).toBe('disabled')
    expect(data.backup.supported).toBe(true)
    expect(data.backup.count).toBeGreaterThan(0)
    expect(data.backup.latest?.file.startsWith('backup-')).toBe(true)
    // 最近一次演练（校验和被篡改）未通过：本月仍算没有成功演练。
    expect(data.backup.lastDrill?.ok).toBe(false)
    expect(data.backup.drillDue).toBe(true)
    expect(data.deadman).toMatchObject({ date: '2026-12-14', deadline: '16:40', expected: false, overdue: false })
    expect(data.snapshots).toEqual({ total: 0, latest: null })
    expect(data.reconciliation).toBeNull()

    // 当天入过模拟盘节奏后才要求结算；超过 16:40 未成功即判逾期。
    await db.execute({
      sql: `INSERT INTO tasks
        (id, type, params_json, status, progress, step, idempotency_key, attempts, model, cost_micros, created_at, lane)
        VALUES ('task-preopen-1', 'paper_preopen_check', '{}', 'succeeded', 100, '完成', ?, 1, 'deterministic', 0, ?, 'core')`,
      args: ['live-paper:paper_preopen_check:2026-12-14', START],
    })
    const overdue = await health.buildPaperDataHealth(now)
    expect(overdue.deadman).toMatchObject({ expected: true, overdue: true, settleStatus: null })
  })
})
