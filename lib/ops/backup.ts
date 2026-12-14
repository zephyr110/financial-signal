import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient } from '@libsql/client'
import type { Client } from '@libsql/client'
import { getDb, LATEST_SCHEMA_VERSION } from '../db'
import { readDbConfig, resolveDbTarget } from '../db-config'
import { shanghaiClock } from '../cockpit/market-hours'
import { compareAccountsRebuild } from './rebuild'

/**
 * 本地库运维：每日 VACUUM INTO 备份、校验和/完整性清单、30 天保留与月度恢复演练。
 * 远端 Turso 由服务方托管，直接返回 skipped；备份文件与清单一律 0600。
 */

export const BACKUP_RETENTION_DAYS = 30
export const RESTORE_DRILL_KEY = 'ops.restore_drill.last'
const DAY_MS = 24 * 60 * 60 * 1000
const BACKUP_FILE_RE = /^backup-\d{8}T\d{9}Z\.db$/
/** 备份内 app_settings 的密钥类键名：api_key / token / secret / password 等一律剔除。 */
const SECRET_SETTING_KEY_RE = /(?:^|[._-])(?:api[_-]?key|key|token|secret|password|passwd|pwd|auth|credential)(?:$|[._-])/i

export type BackupSkipReason = 'REMOTE_DB' | 'MEMORY_DB'

export interface BackupManifest {
  version: 1
  file: string
  createdAt: string
  reason: string
  bytes: number
  sha256: string
  integrity: 'ok'
  schemaVersion: number
  redactedSettings: string[]
}

export interface DbBackupResult {
  file: string
  path: string
  manifestPath: string
  manifest: BackupManifest
  removed: string[]
}

export interface OpsSkipped {
  skipped: true
  reason: BackupSkipReason
}

export function isOpsSkipped(value: { skipped: boolean }): value is OpsSkipped {
  return value.skipped === true
}

export interface DbBackupSuccess extends DbBackupResult {
  skipped: false
}

export interface RestoreDrillSuccess extends RestoreDrillResult {
  skipped: false
}

export interface RestoreDrillCheck {
  name: 'checksum' | 'integrity' | 'schema' | 'paper_rebuild'
  label: string
  pass: boolean
  detail?: string
}

export interface RestoreDrillResult {
  createdAt: string
  ok: boolean
  backup: { file: string; createdAt: string; sha256: string }
  checks: RestoreDrillCheck[]
  rebuild: {
    accounts: number
    driftAccounts: Array<{ accountId: string; kind: string; diffs: string[] }>
  }
  latestReconciliation: { tradeDate: string; status: string; mismatchCents: number } | null
  durationMs: number
}

function resolveLocalDb(env: Record<string, string | undefined> = process.env): { file: string } | { skipped: BackupSkipReason } {
  let url: string
  try {
    url = resolveDbTarget(env, readDbConfig()).url
  } catch {
    return { skipped: 'REMOTE_DB' }
  }
  if (!url.startsWith('file:')) return { skipped: 'REMOTE_DB' }
  const file = url.slice('file:'.length)
  if (!file || file.startsWith(':')) return { skipped: 'MEMORY_DB' }
  return { file: path.resolve(file) }
}

/** 默认与主库同机不同目录（<db 目录>/backups）；BACKUP_DIR 可指向外部磁盘。 */
export function resolveBackupDir(env: Record<string, string | undefined> = process.env): string | null {
  const local = resolveLocalDb(env)
  if ('skipped' in local) return null
  return path.resolve(env.BACKUP_DIR || path.join(path.dirname(local.file), 'backups'))
}

function backupStamp(now: Date): string {
  // 2026-12-14T10:05:00.000Z → 20261214T100500000Z，文件名可按字典序排序。
  return now.toISOString().replace(/[-:.]/g, '')
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function firstValue(row: Record<string, unknown>): string {
  const key = Object.keys(row)[0]
  return key ? String(row[key]) : ''
}

function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* 清理失败不覆盖原始错误 */ }
    throw err
  }
  try { fs.chmodSync(file, 0o600) } catch { /* Windows 上 chmod 基本无效 */ }
}

function ensureSecretFree(client: Client): Promise<string[]> {
  return (async () => {
    const keysRes = await client.execute('SELECT key FROM app_settings')
    const redacted: string[] = []
    for (const row of keysRes.rows) {
      const key = String(row.key)
      if (!SECRET_SETTING_KEY_RE.test(key)) continue
      await client.execute({ sql: 'DELETE FROM app_settings WHERE key = ?', args: [key] })
      redacted.push(key)
    }
    // 删除只清逻辑页：VACUUM 重写文件，避免密钥残留在空闲页里。
    if (redacted.length) await client.execute('VACUUM')
    return redacted
  })()
}

async function integrityCheck(client: Client): Promise<string> {
  const res = await client.execute('PRAGMA integrity_check')
  return res.rows.map((row) => firstValue(row as unknown as Record<string, unknown>)).join('; ')
}

async function schemaVersionOf(client: Client): Promise<number> {
  try {
    const res = await client.execute('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')
    return Number(res.rows[0]?.v ?? 0)
  } catch {
    return 0
  }
}

function parseManifest(file: string): BackupManifest | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BackupManifest>
    if (!raw || typeof raw !== 'object' || typeof raw.file !== 'string' || typeof raw.sha256 !== 'string') return null
    return {
      version: 1,
      file: raw.file,
      createdAt: String(raw.createdAt || ''),
      reason: String(raw.reason || ''),
      bytes: Number(raw.bytes || 0),
      sha256: raw.sha256,
      integrity: 'ok',
      schemaVersion: Number(raw.schemaVersion || 0),
      redactedSettings: Array.isArray(raw.redactedSettings) ? raw.redactedSettings.map(String) : [],
    }
  } catch {
    return null
  }
}

/** 列出目录内带清单的备份，按创建时间倒序；无清单/坏清单的旧文件忽略。 */
export function listBackups(dir: string): BackupManifest[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out: BackupManifest[] = []
  for (const name of names) {
    if (!name.endsWith('.json') || !BACKUP_FILE_RE.test(name.replace(/\.json$/, '.db'))) continue
    const manifest = parseManifest(path.join(dir, name))
    if (manifest && fs.existsSync(path.join(dir, manifest.file))) out.push(manifest)
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

export function latestBackup(dir: string): BackupManifest | null {
  return listBackups(dir)[0] ?? null
}

async function pruneOldBackups(dir: string, now: Date, retentionDays: number, keep: Set<string>): Promise<string[]> {
  const cutoff = now.getTime() - retentionDays * DAY_MS
  const removed: string[] = []
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return removed
  }
  for (const name of names) {
    if (!BACKUP_FILE_RE.test(name) || keep.has(name)) continue
    const full = path.join(dir, name)
    const manifest = parseManifest(path.join(dir, name.replace(/\.db$/, '.json')))
    let created = manifest?.createdAt ? new Date(manifest.createdAt).getTime() : 0
    if (!created) {
      try { created = fs.statSync(full).mtimeMs } catch { continue }
    }
    if (created >= cutoff) continue
    try {
      fs.rmSync(full, { force: true })
      fs.rmSync(path.join(dir, name.replace(/\.db$/, '.json')), { force: true })
      removed.push(name)
    } catch { /* 保留到下一轮再删 */ }
  }
  return removed
}

/** 每日备份：VACUUM INTO → 剔除 app_settings 里的密钥 → integrity_check → sha256 清单 → 清理过期。 */
export async function createDbBackup(options: {
  now?: Date
  reason?: string
  dir?: string
  env?: Record<string, string | undefined>
  retentionDays?: number
} = {}): Promise<OpsSkipped | DbBackupSuccess> {
  const env = options.env ?? process.env
  const local = resolveLocalDb(env)
  if ('skipped' in local) return { skipped: true, reason: local.skipped }
  const dir = path.resolve(options.dir ?? env.BACKUP_DIR ?? path.join(path.dirname(local.file), 'backups'))
  const now = options.now ?? new Date()
  const retentionDays = options.retentionDays ?? BACKUP_RETENTION_DAYS
  const sourceDb = await getDb()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch { /* 目录权限尽力而为 */ }

  const stamp = backupStamp(now)
  const file = `backup-${stamp}.db`
  const dest = path.join(dir, file)
  if (fs.existsSync(dest)) throw new Error(`备份文件已存在：${file}`)
  await sourceDb.execute(`VACUUM INTO ${sqlLiteral(dest)}`)

  let redactedSettings: string[] = []
  let integrity = ''
  let schemaVersion = 0
  const copy = createClient({ url: `file:${dest}` })
  try {
    redactedSettings = await ensureSecretFree(copy)
    integrity = await integrityCheck(copy)
    if (integrity !== 'ok') throw new Error(`备份完整性校验未通过：${integrity}`)
    schemaVersion = await schemaVersionOf(copy)
  } catch (err) {
    copy.close()
    try { fs.rmSync(dest, { force: true }) } catch { /* 坏备份不留在目录里 */ }
    throw err
  }
  copy.close()
  try { fs.chmodSync(dest, 0o600) } catch { /* Windows 上忽略 */ }

  const manifest: BackupManifest = {
    version: 1,
    file,
    createdAt: now.toISOString(),
    reason: options.reason || 'manual',
    bytes: fs.statSync(dest).size,
    sha256: sha256File(dest),
    integrity: 'ok',
    schemaVersion,
    redactedSettings,
  }
  const manifestPath = path.join(dir, `backup-${stamp}.json`)
  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const removed = await pruneOldBackups(dir, now, retentionDays, new Set([file]))

  return { skipped: false, file, path: dest, manifestPath, manifest, removed }
}

async function latestReconciliationOf(client: Client): Promise<RestoreDrillResult['latestReconciliation']> {
  try {
    const res = await client.execute(
      `SELECT r.trade_date, r.status, r.mismatch_cents
       FROM paper_reconciliations r JOIN paper_accounts a ON a.id = r.account_id
       WHERE a.kind = 'user' ORDER BY r.trade_date DESC LIMIT 1`,
    )
    const row = res.rows[0]
    if (!row) return null
    return {
      tradeDate: String(row.trade_date),
      status: String(row.status),
      mismatchCents: Number(row.mismatch_cents || 0),
    }
  } catch {
    return null
  }
}

async function saveRestoreDrillResult(result: RestoreDrillResult): Promise<void> {
  try {
    const db = await getDb()
    await db.execute({
      sql: `INSERT INTO app_settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      args: [RESTORE_DRILL_KEY, JSON.stringify(result)],
    })
  } catch (err) {
    // 结果已拿到，写不进设置不应把演练判成失败；数据健康页会看不到这次记录。
    console.error('[ops/backup] 记录恢复演练结果失败:', err instanceof Error ? err.message : err)
  }
}

export async function readRestoreDrillResult(): Promise<RestoreDrillResult | null> {
  try {
    const db = await getDb()
    const res = await db.execute({ sql: 'SELECT value FROM app_settings WHERE key = ?', args: [RESTORE_DRILL_KEY] })
    if (!res.rows.length) return null
    return JSON.parse(String(res.rows[0].value)) as RestoreDrillResult
  } catch {
    return null
  }
}

/**
 * 月度恢复演练：把最新备份复制到临时目录，校验校验和/完整性/schema 版本，
 * 在副本上重建账本并与物化表比对，结果写入 app_settings 供数据健康页展示。
 */
export async function runRestoreDrill(options: {
  now?: Date
  dir?: string
  env?: Record<string, string | undefined>
} = {}): Promise<OpsSkipped | RestoreDrillSuccess> {
  const env = options.env ?? process.env
  const local = resolveLocalDb(env)
  if ('skipped' in local) return { skipped: true, reason: local.skipped }
  const now = options.now ?? new Date()
  const dir = path.resolve(options.dir ?? env.BACKUP_DIR ?? path.join(path.dirname(local.file), 'backups'))
  const manifest = latestBackup(dir)
  if (!manifest) throw new Error('尚未生成数据库备份，无法演练')
  const backupPath = path.join(dir, manifest.file)
  if (!fs.existsSync(backupPath)) throw new Error(`备份文件不存在：${manifest.file}`)

  const startedAt = Date.now()
  const checks: RestoreDrillCheck[] = []
  const actualSha = sha256File(backupPath)
  const checksumOk = actualSha === manifest.sha256
  checks.push({
    name: 'checksum',
    label: '校验和',
    pass: checksumOk,
    ...(checksumOk ? {} : { detail: `清单 ${manifest.sha256.slice(0, 12)}… ≠ 实际 ${actualSha.slice(0, 12)}…` }),
  })

  let rebuild: RestoreDrillResult['rebuild'] = { accounts: 0, driftAccounts: [] }
  let latestReconciliation: RestoreDrillResult['latestReconciliation'] = null
  if (checksumOk) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paper-restore-drill-'))
    const copyPath = path.join(tmpDir, manifest.file)
    try {
      fs.copyFileSync(backupPath, copyPath)
      try { fs.chmodSync(copyPath, 0o600) } catch { /* 临时副本权限尽力而为 */ }
      const client = createClient({ url: `file:${copyPath}` })
      try {
        const integrity = await integrityCheck(client)
        checks.push({ name: 'integrity', label: 'PRAGMA integrity_check', pass: integrity === 'ok', ...(integrity === 'ok' ? {} : { detail: integrity }) })
        const schemaVersion = await schemaVersionOf(client)
        const schemaOk = schemaVersion <= LATEST_SCHEMA_VERSION
        checks.push({
          name: 'schema',
          label: 'schema 版本',
          pass: schemaOk,
          ...(schemaVersion === LATEST_SCHEMA_VERSION ? {} : { detail: `备份 v${schemaVersion} / 当前 v${LATEST_SCHEMA_VERSION}` }),
        })
        try {
          rebuild = await compareAccountsRebuild(client, now)
          const driftCount = rebuild.driftAccounts.length
          checks.push({
            name: 'paper_rebuild',
            label: '账本重建与物化表一致',
            pass: driftCount === 0,
            detail: driftCount
              ? `${driftCount}/${rebuild.accounts} 个账户有偏差`
              : `重建 ${rebuild.accounts} 个账户`,
          })
        } catch (err) {
          checks.push({
            name: 'paper_rebuild',
            label: '账本重建与物化表一致',
            pass: false,
            detail: err instanceof Error ? err.message : String(err),
          })
        }
        latestReconciliation = await latestReconciliationOf(client)
      } finally {
        client.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  } else {
    checks.push({ name: 'integrity', label: 'PRAGMA integrity_check', pass: false, detail: '校验和不匹配，未打开备份' })
    checks.push({ name: 'paper_rebuild', label: '账本重建与物化表一致', pass: false, detail: '校验和不匹配，未执行' })
  }

  const result: RestoreDrillResult = {
    createdAt: now.toISOString(),
    ok: checks.every((check) => check.pass),
    backup: { file: manifest.file, createdAt: manifest.createdAt, sha256: manifest.sha256 },
    checks,
    rebuild,
    latestReconciliation,
    durationMs: Date.now() - startedAt,
  }
  await saveRestoreDrillResult(result)
  return { skipped: false, ...result }
}

export interface BackupStatus {
  supported: boolean
  reason?: BackupSkipReason
  retentionDays: number
  count: number
  latest: BackupManifest | null
  lastDrill: RestoreDrillResult | null
  drillDue: boolean
}

/** 数据健康页用的备份概览；不暴露绝对路径。 */
export async function getBackupStatus(now = new Date(), env: Record<string, string | undefined> = process.env): Promise<BackupStatus> {
  const local = resolveLocalDb(env)
  const lastDrill = await readRestoreDrillResult()
  if ('skipped' in local) {
    return { supported: false, reason: local.skipped, retentionDays: BACKUP_RETENTION_DAYS, count: 0, latest: null, lastDrill, drillDue: false }
  }
  const dir = path.resolve(env.BACKUP_DIR || path.join(path.dirname(local.file), 'backups'))
  const backups = listBackups(dir)
  const month = shanghaiClock(now).date.slice(0, 7)
  let drillDoneThisMonth = false
  if (lastDrill?.ok) {
    try {
      drillDoneThisMonth = shanghaiClock(new Date(lastDrill.createdAt)).date.slice(0, 7) === month
    } catch { drillDoneThisMonth = false }
  }
  return {
    supported: true,
    retentionDays: BACKUP_RETENTION_DAYS,
    count: backups.length,
    latest: backups[0] ?? null,
    lastDrill,
    drillDue: !drillDoneThisMonth,
  }
}
