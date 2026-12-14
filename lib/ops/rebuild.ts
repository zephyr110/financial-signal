import type { Client } from '@libsql/client'
import { getDb } from '../db'
import { shanghaiClock } from '../cockpit/market-hours'
import { derivePositions } from '../paper/ledger'
import {
  loadPaperLedger,
  recordPaperRiskEvent,
  refreshPaperAccountCash,
  refreshPaperPositions,
  setPaperKillSwitch,
  writePaperAudit,
} from '../paper/repo'

/**
 * paper-rebuild：从仅追加流水与批次重算现金、持仓、可用数量，与物化表逐项比对。
 * 比对在事务内重算后回滚、不回写原件；不一致的账户由调用方决定停机还是仅报告。
 */

type Conn = Parameters<typeof refreshPaperAccountCash>[0]

export interface RebuildDriftAccount {
  accountId: string
  kind: string
  diffs: string[]
}

export interface RebuildComparison {
  tradeDate: string
  accounts: number
  driftAccounts: RebuildDriftAccount[]
}

export async function paperTablesPresent(client: Client): Promise<boolean> {
  try {
    const res = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'paper_accounts'")
    return res.rows.length > 0
  } catch {
    return false
  }
}

/** 物化持仓是按最近一次结算日刷新的，日期取流水里出现过的最大交易日。 */
export async function rebuildTradeDate(client: Client, now: Date): Promise<string> {
  for (const sql of [
    'SELECT MAX(trade_date) AS d FROM paper_reconciliations',
    'SELECT MAX(trade_date) AS d FROM paper_cash_entries',
    'SELECT MAX(trade_date) AS d FROM paper_orders',
  ]) {
    try {
      const res = await client.execute(sql)
      const value = res.rows[0]?.d
      if (value) return String(value)
    } catch { /* 表不存在时继续尝试下一个来源 */ }
  }
  return shanghaiClock(now).date
}

export async function compareAccountsRebuild(
  client: Client,
  now: Date,
  tradeDateOverride?: string,
): Promise<RebuildComparison> {
  if (!(await paperTablesPresent(client))) return { tradeDate: tradeDateOverride ?? shanghaiClock(now).date, accounts: 0, driftAccounts: [] }
  const tradeDate = tradeDateOverride ?? await rebuildTradeDate(client, now)
  const accountsRes = await client.execute('SELECT id, kind, cash_cents FROM paper_accounts')
  const storedPosRes = await client.execute(
    'SELECT account_id, symbol_code, total_qty, available_qty, frozen_qty, avg_cost_cents FROM paper_positions',
  )
  const storedPositions = new Map<string, Map<string, { totalQty: number; availableQty: number; frozenQty: number; avgCostCents: number }>>()
  for (const row of storedPosRes.rows) {
    const accountId = String(row.account_id)
    if (!storedPositions.has(accountId)) storedPositions.set(accountId, new Map())
    storedPositions.get(accountId)!.set(String(row.symbol_code), {
      totalQty: Number(row.total_qty),
      availableQty: Number(row.available_qty),
      frozenQty: Number(row.frozen_qty),
      avgCostCents: Number(row.avg_cost_cents),
    })
  }

  const driftAccounts: RebuildDriftAccount[] = []
  for (const row of accountsRes.rows) {
    const accountId = String(row.id)
    const kind = String(row.kind)
    const diffs: string[] = []
    let rebuiltCash = 0
    let rebuilt: ReturnType<typeof derivePositions> = []
    const tx = await client.transaction('write')
    try {
      const conn = tx as unknown as Conn
      rebuiltCash = await refreshPaperAccountCash(conn, accountId)
      await refreshPaperPositions(conn, accountId, tradeDate)
      const ledger = await loadPaperLedger(accountId, conn)
      rebuilt = derivePositions({
        lots: ledger.lots,
        closes: ledger.closes,
        reservations: ledger.reservations,
        tradeDate,
      })
      await tx.rollback()
    } catch (err) {
      await tx.rollback().catch(() => {})
      driftAccounts.push({
        accountId,
        kind,
        diffs: [`重建失败：${err instanceof Error ? err.message : String(err)}`],
      })
      continue
    }

    const storedCash = Number(row.cash_cents)
    if (storedCash !== rebuiltCash) diffs.push(`cash_cents 物化 ${storedCash} ≠ 重建 ${rebuiltCash}`)

    const before = storedPositions.get(accountId) ?? new Map()
    const after = new Map(rebuilt.map((p) => [p.symbolCode, p]))
    for (const [symbol, expected] of after) {
      const actual = before.get(symbol)
      if (!actual) {
        diffs.push(`${symbol} 物化持仓缺失（重建 ${expected.totalQty} 股）`)
        continue
      }
      if (actual.totalQty !== expected.totalQty) diffs.push(`${symbol} total_qty 物化 ${actual.totalQty} ≠ 重建 ${expected.totalQty}`)
      if (actual.availableQty !== expected.availableQty) diffs.push(`${symbol} available_qty 物化 ${actual.availableQty} ≠ 重建 ${expected.availableQty}`)
      if (actual.frozenQty !== expected.frozenQty) diffs.push(`${symbol} frozen_qty 物化 ${actual.frozenQty} ≠ 重建 ${expected.frozenQty}`)
      if (actual.avgCostCents !== expected.avgCostCents) diffs.push(`${symbol} avg_cost_cents 物化 ${actual.avgCostCents} ≠ 重建 ${expected.avgCostCents}`)
    }
    for (const symbol of before.keys()) {
      if (!after.has(symbol)) diffs.push(`${symbol} 物化持仓多余（重建无持仓）`)
    }
    if (diffs.length) driftAccounts.push({ accountId, kind, diffs })
  }
  return { tradeDate, accounts: accountsRes.rows.length, driftAccounts }
}

export interface PaperRebuildResult extends RebuildComparison {
  ok: boolean
  checkedAt: string
  killSwitched: string[]
}

/**
 * 对当前库执行一次重建核对；有偏差的账户立即置 LEDGER_MISMATCH 停机并留风控事件与审计。
 */
export async function verifyPaperLedgerRebuild(input: {
  now?: Date | string
  tradeDate?: string
} = {}): Promise<PaperRebuildResult> {
  const now = input.now instanceof Date ? input.now : new Date(input.now ?? Date.now())
  const checkedAt = now.toISOString()
  const db = await getDb()
  const comparison = await compareAccountsRebuild(db as unknown as Client, now, input.tradeDate)
  const killSwitched: string[] = []
  for (const drift of comparison.driftAccounts) {
    if (!drift.diffs.every((d) => d.startsWith('重建失败'))) {
      await recordPaperRiskEvent(db, {
        accountId: drift.accountId,
        rule: 'ledger_rebuild',
        severity: 'block',
        action: 'kill_switch',
        message: `账本重建与物化表不一致：${drift.diffs.join('；')}`,
        detail: { diffs: drift.diffs },
        dataQuality: 'fail',
        refType: 'rebuild',
        createdAt: checkedAt,
      })
      await setPaperKillSwitch({ accountId: drift.accountId, reason: 'LEDGER_MISMATCH', now: checkedAt })
      await writePaperAudit(db, {
        actor: 'paper-rebuild',
        action: 'ledger.rebuild_mismatch',
        entityType: 'paper_account',
        entityId: drift.accountId,
        payload: { diffs: drift.diffs, tradeDate: comparison.tradeDate },
        createdAt: checkedAt,
      })
      killSwitched.push(drift.accountId)
    }
  }
  return {
    ...comparison,
    ok: comparison.driftAccounts.length === 0,
    checkedAt,
    killSwitched,
  }
}
