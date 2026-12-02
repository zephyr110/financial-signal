import { getDb } from '../../db'
import { fetchWithTimeout, type FetchLike } from './http'
import { assertNoDemoData, markSourceFailure, markSourceSuccess } from './registry'

/**
 * 两融汇总（T2）：东方财富转载的交易所日汇总。
 * Tushare 的 margin 接口需要更高积分（40203），这里只取公开的融资/融券余额与买入额；
 * 数据为 T-1，展示层必须带截至日期，不能混进当日收盘简报的口径。
 */

const ENDPOINT = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
const SOURCE_ID = 'eastmoney_margin'
const HISTORY_ROWS = 800
const WRITE_CHUNK = 100
const TIMEOUT_MS = 20_000
const HEADERS = {
  Referer: 'https://data.eastmoney.com/',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
}

type Row = Record<string, unknown>

export interface MarginRow {
  tradeDate: string
  /** 以下金额均为亿元。 */
  financingBalance: number
  securitiesBalance: number
  totalBalance: number
  financingBuy: number
  circulatingMv: number | null
  /** 融资余额占流通市值，百分数（2.4 = 2.4%）。 */
  financingPct: number | null
}

export interface MarginIngestResult {
  tradeDate: string
  rows: number
  warnings: string[]
}

function optNum(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function yi(value: number): number {
  return round2(value / 1e8)
}

function parseDate(value: unknown): string | null {
  const raw = String(value ?? '')
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw)
  return match ? match[1] : null
}

/** 解析东财 RPTA_RZRQ_LSHJ 的 data 数组；缺字段、负值或总额非正的行整行丢弃，不补零。 */
export function parseMarginRows(raw: unknown): MarginRow[] {
  if (!Array.isArray(raw)) return []
  const byDate = new Map<string, MarginRow>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Row
    const tradeDate = parseDate(row.DIM_DATE)
    const financing = optNum(row.RZYE)
    const securities = optNum(row.RQYE)
    const total = optNum(row.RZRQYE)
    const buy = optNum(row.RZMRE)
    if (!tradeDate || financing == null || securities == null || total == null || buy == null) continue
    if (financing < 0 || securities < 0 || total <= 0 || buy < 0) continue
    const circ = optNum(row.LTSZ)
    byDate.set(tradeDate, {
      tradeDate,
      financingBalance: yi(financing),
      securitiesBalance: yi(securities),
      totalBalance: yi(total),
      financingBuy: yi(buy),
      circulatingMv: circ != null && circ > 0 ? yi(circ) : null,
      financingPct: optNum(row.RZYEZB),
    })
  }
  return [...byDate.values()].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate))
}

async function saveRows(rows: MarginRow[], fetchedAt: string): Promise<void> {
  const db = await getDb()
  const tx = await db.transaction('write')
  try {
    for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
      const chunk = rows.slice(start, start + WRITE_CHUNK)
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)').join(', ')
      const args: unknown[] = []
      for (const row of chunk) {
        args.push(
          row.tradeDate,
          row.financingBalance,
          row.securitiesBalance,
          row.totalBalance,
          row.financingBuy,
          row.circulatingMv,
          row.financingPct,
          SOURCE_ID,
          fetchedAt,
          fetchedAt,
        )
      }
      await tx.execute({
        sql: `INSERT INTO margin_overview
                (trade_date, financing_balance, securities_balance, total_balance, financing_buy,
                 circulating_mv, financing_pct, source_id, is_demo, fetched_at, created_at)
              VALUES ${placeholders}
              ON CONFLICT(trade_date) DO UPDATE SET
                financing_balance = excluded.financing_balance,
                securities_balance = excluded.securities_balance,
                total_balance = excluded.total_balance,
                financing_buy = excluded.financing_buy,
                circulating_mv = excluded.circulating_mv,
                financing_pct = excluded.financing_pct,
                source_id = excluded.source_id,
                fetched_at = excluded.fetched_at`,
        args,
      })
    }
    await tx.commit()
  } catch (err) {
    try { await tx.rollback() } catch { /* tx 已关闭 */ }
    throw err
  }
}

async function previousOpenDate(today: string): Promise<string | null> {
  const db = await getDb()
  const res = await db.execute({
    sql: `SELECT MAX(trade_date) AS d FROM trading_calendar WHERE is_open = 1 AND trade_date < ?`,
    args: [today],
  })
  return res.rows[0]?.d ? String(res.rows[0].d) : null
}

/**
 * 交易所只在下一交易日开市前公布前一交易日汇总。早上抓取时以“上一开市日是否已入库”
 * 判定是否真的更新；日历缺失或查询失败时无法确认披露，updated 保持 false，交给调度器重试。
 */
export async function ingestMarginIfPublished(
  today: string,
  options: { fetchImpl?: FetchLike } = {},
): Promise<{
  updated: boolean
  tradeDate: string
  expected: string | null
}> {
  const expected = await previousOpenDate(today)
  const result = await ingestMargin({ fetchImpl: options.fetchImpl })
  return {
    updated: expected != null && result.tradeDate >= expected,
    tradeDate: result.tradeDate,
    expected,
  }
}

export async function ingestMargin(options: {
  fetchImpl?: FetchLike
  historyRows?: number
} = {}): Promise<MarginIngestResult> {
  const fetchImpl = fetchWithTimeout(options.fetchImpl || fetch, TIMEOUT_MS)
  const pageSize = Math.min(Math.max(options.historyRows ?? HISTORY_ROWS, 1), HISTORY_ROWS)
  await assertNoDemoData()
  try {
    const params = new URLSearchParams({
      reportName: 'RPTA_RZRQ_LSHJ',
      columns: 'DIM_DATE,RZYE,RQYE,RZRQYE,RZMRE,LTSZ,RZYEZB',
      source: 'WEB',
      sortColumns: 'dim_date',
      sortTypes: '-1',
      pageNumber: '1',
      pageSize: String(pageSize),
    })
    const res = await fetchImpl(`${ENDPOINT}?${params}`, { headers: HEADERS })
    if (!res.ok) throw new Error(`两融接口 HTTP ${res.status}`)
    const json = await res.json() as {
      success?: boolean
      message?: string
      result?: { data?: unknown }
    }
    if (json.success !== true) throw new Error(`两融接口返回失败：${json.message || 'unknown'}`)
    const rows = parseMarginRows(json.result?.data)
    if (rows.length === 0) throw new Error('两融接口没有可用数据')
    await saveRows(rows, new Date().toISOString())
    await markSourceSuccess(SOURCE_ID)
    return {
      tradeDate: rows[rows.length - 1].tradeDate,
      rows: rows.length,
      warnings: [],
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await markSourceFailure(SOURCE_ID, message).catch(() => {})
    throw err
  }
}
