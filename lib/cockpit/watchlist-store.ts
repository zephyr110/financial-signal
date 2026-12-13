/**
 * 自选个股的唯一写入层：规范代码、兼容旧版裸代码行，并统一行情补库入队。
 * API、Agent 的 watchlist_add 与 watch_event 都走这里，避免三套 upsert 语义分叉。
 */
import { getDb } from '../db'
import { normalizeCode } from './codes'
import { enqueueMarketBackfill } from './tasks'

export interface WatchlistRow {
  /** 库里实际存储的代码；旧数据可能是未归一化的裸代码。 */
  code: string
  note: string | null
}

/** 旧版 watch_event 直接写模型给的裸代码，同标的可能同时有 '688041' 与 '688041.SH'。 */
export async function findWatchlistItem(code: string): Promise<WatchlistRow | null> {
  const normalized = normalizeCode(code)
  if (!normalized) return null
  const db = await getDb()
  const bare = normalized.split('.')[0]
  const res = await db.execute({
    sql: 'SELECT code, note FROM watchlist_items WHERE code IN (?, ?) ORDER BY code = ? DESC LIMIT 1',
    args: [normalized, bare, normalized],
  })
  const row = res.rows[0]
  if (!row) return null
  return { code: String(row.code), note: row.note == null ? null : String(row.note) }
}

export interface UpsertWatchlistInput {
  code: string
  /** 空串/null 表示没有新备注。 */
  note?: string | null
  /** true 时按传入值覆盖（空串清空）；false 时只在传入备注非空时覆盖。 */
  noteProvided?: boolean
  /** 行没有备注时写入的兜底文案。 */
  fallbackNote?: string
}

export async function upsertWatchlistItem(
  input: UpsertWatchlistInput,
): Promise<{ existed: boolean; previousNote: string | null }> {
  const code = normalizeCode(input.code)
  if (!code) throw new Error('股票代码无效')
  const db = await getDb()
  const existing = await findWatchlistItem(code)
  if (existing && existing.code !== code) {
    // 把旧版裸代码行迁到规范代码，避免同一标的出现两行。
    try {
      await db.execute({ sql: 'UPDATE watchlist_items SET code = ? WHERE code = ?', args: [code, existing.code] })
      existing.code = code
    } catch { /* 规范代码行已被并发写入 */ }
  }
  const note = input.note == null ? null : String(input.note).trim() || null
  await db.execute({
    sql: `INSERT INTO watchlist_items (code, note, created_at) VALUES (?, ?, ?)
          ON CONFLICT(code) DO UPDATE SET note =
            CASE WHEN ? = 1 THEN excluded.note
                 WHEN excluded.note IS NOT NULL AND excluded.note <> '' THEN excluded.note
                 ELSE watchlist_items.note END`,
    args: [code, note, new Date().toISOString(), input.noteProvided ? 1 : 0],
  })
  if (input.fallbackNote) {
    await db.execute({
      sql: 'UPDATE watchlist_items SET note = ? WHERE code = ? AND note IS NULL',
      args: [input.fallbackNote, code],
    })
  }
  try {
    await enqueueMarketBackfill(code)
  } catch (err) {
    // 补库排队失败不影响自选写入；下次行情入库会再扫一遍漏项。
    console.error('[cockpit/watchlist] backfill', err instanceof Error ? err.message : err)
  }
  return { existed: Boolean(existing), previousNote: existing?.note ?? null }
}

/** 删除自选；目标已不在自选时返回 removed:false，让重复确认保持幂等。 */
export async function removeWatchlistItem(code: string): Promise<{
  removed: boolean
  previousNote: string | null
}> {
  const normalized = normalizeCode(code)
  if (!normalized) return { removed: false, previousNote: null }
  const db = await getDb()
  const existing = await findWatchlistItem(normalized)
  if (!existing) return { removed: false, previousNote: null }
  // 规范代码与裸代码两行并存时一起清掉，避免“删了还在”。
  const bare = normalized.split('.')[0]
  await db.execute({ sql: 'DELETE FROM watchlist_items WHERE code IN (?, ?)', args: [normalized, bare] })
  return { removed: true, previousNote: existing.note }
}
