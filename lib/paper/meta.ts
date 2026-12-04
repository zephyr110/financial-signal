import crypto from 'crypto'
import { getDb } from '../db'
import { fundLimitPctBp, fundUniverseCodes } from '../cockpit/fund-codes'
import { researchCodes } from '../cockpit/universe'
import { addCalendarDays } from './calendar'
import { isFundBoard, lotRuleFor, priceLimitBpFor, resolveBoard } from './market'
import { stableStringify } from './policy'
import type { PaperBoard, SymbolMeta } from './types'

/**
 * 标的元数据同步：paper_symbol_meta 是 SCD2，下游确认与结算都按 valid_from/valid_to 取值。
 * 名称/行业从 symbols 表来，上市日暂用最早一根日线近似（免费源没有更可靠的字段）。
 */

const BOARD_EXCHANGE: Record<PaperBoard, 'SH' | 'SZ' | 'BJ'> = {
  main_sh: 'SH',
  star: 'SH',
  main_sz: 'SZ',
  chinext: 'SZ',
  bse: 'BJ',
  fund_sh: 'SH',
  fund_sz: 'SZ',
}

export interface PaperMetaSyncResult {
  symbols: string[]
  inserted: number
  closed: number
  unchanged: number
  skipped: Array<{ symbolCode: string; reason: string }>
}

const str = (v: unknown): string => (v == null ? '' : String(v))

function isStName(name: string): boolean {
  return /st/i.test(name)
}

/** 当前宇宙 = 实验池 ∪ 各账户持仓；实验池为空时回落到研究池（自选 ∪ 持仓）。 */
export async function loadPaperUniverse(input: {
  experimentId?: string | null
  limit?: number
} = {}): Promise<{ symbols: string[]; holdings: Set<string>; pooled: string[] }> {
  const db = await getDb()
  const limit = input.limit ?? 60
  const pooled: string[] = []
  if (input.experimentId) {
    const r = await db.execute({
      sql: `SELECT symbol_code FROM paper_universe
            WHERE experiment_id = ? AND removed_at IS NULL ORDER BY added_at, symbol_code`,
      args: [input.experimentId],
    })
    pooled.push(...r.rows.map((row) => str(row.symbol_code)).filter(Boolean))
  }
  const research = await researchCodes(limit)
  const holdingsR = await db.execute({
    sql: `SELECT DISTINCT p.symbol_code FROM paper_positions p
          JOIN paper_accounts a ON a.id = p.account_id
          WHERE p.total_qty > 0 AND a.status = 'active'`,
    args: [],
  })
  const holdings = new Set<string>(
    holdingsR.rows.map((row) => str(row.symbol_code)),
  )
  // 持仓与新研究标的优先：池满 60 后先截断池内旧成员，避免新自选/持仓永远进不来。
  const base = [...new Set<string>([...holdings, ...research, ...pooled])].slice(0, limit)
  // 默认基金候选追加在股票之后，不占 60 只股票名额，也不把研究池挤爆。
  const fundCodes = fundUniverseCodes().filter((code) => !base.includes(code))
  const symbols: string[] = [...base, ...fundCodes]
  return { symbols, holdings, pooled }
}

export async function syncPaperUniverse(input: {
  experimentId: string
  now?: string
}): Promise<{ added: number }> {
  const db = await getDb()
  const now = input.now ?? new Date().toISOString()
  const { symbols, holdings } = await loadPaperUniverse({ experimentId: input.experimentId })
  let added = 0
  for (const symbolCode of symbols) {
    const source = holdings.has(symbolCode) ? 'holding' : 'system'
    const r = await db.execute({
      sql: `INSERT INTO paper_universe (experiment_id, symbol_code, source, reason, added_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(experiment_id, symbol_code) DO UPDATE SET
              removed_at = NULL,
              source = CASE WHEN excluded.source = 'holding' THEN 'holding' ELSE paper_universe.source END`,
      args: [input.experimentId, symbolCode, source, holdings.has(symbolCode) ? '当前持仓' : '研究池', now],
    })
    if ((r.rowsAffected ?? 0) > 0) added += 1
  }
  return { added }
}

/** 写入/更新当日元数据；内容未变只保证有一行，不产生新的 SCD2 版本。 */
export async function syncPaperSymbolMeta(input: {
  tradeDate: string
  experimentId?: string | null
}): Promise<PaperMetaSyncResult> {
  const db = await getDb()
  const { symbols } = await loadPaperUniverse({ experimentId: input.experimentId })
  const result: PaperMetaSyncResult = {
    symbols: [],
    inserted: 0,
    closed: 0,
    unchanged: 0,
    skipped: [],
  }

  for (const symbolCode of symbols) {
    const board = resolveBoard(symbolCode)
    if (!board) {
      result.skipped.push({ symbolCode, reason: '无法识别板别' })
      continue
    }
    const [barR, existingR] = await Promise.all([
      db.execute({
        sql: `SELECT MIN(trade_date) AS first_date FROM market_bars
              WHERE code = ? AND adjust_type = 'raw'`,
        args: [symbolCode],
      }),
      db.execute({
        sql: `SELECT * FROM paper_symbol_meta
              WHERE symbol_code = ? AND valid_to IS NULL
              ORDER BY valid_from DESC LIMIT 1`,
        args: [symbolCode],
      }),
    ])
    const listedFromBar = str(barR.rows[0]?.first_date) || null
    let meta: Omit<SymbolMeta, 'symbolCode' | 'validFrom' | 'validTo'>

    if (isFundBoard(board)) {
      const fundR = await db.execute({
        sql: `SELECT name, fund_type, invest_type, benchmark, list_date, delist_date
              FROM fund_basics WHERE code = ?`,
        args: [symbolCode],
      })
      if (!fundR.rows.length) {
        result.skipped.push({ symbolCode, reason: '缺少 fund_basics 元数据' })
        continue
      }
      const fund = fundR.rows[0]
      const name = str(fund.name)
      if (!name) {
        result.skipped.push({ symbolCode, reason: '名称为空' })
        continue
      }
      // invest_type 能区分宽基/行业/债券等，比 fund_type 更适合当行业集中度分组键。
      const typeLabel = str(fund.invest_type) || str(fund.fund_type) || '其他'
      meta = {
        name,
        exchange: BOARD_EXCHANGE[board],
        board,
        industryCode: `基金:${typeLabel}`,
        industryName: `基金·${typeLabel}`,
        isSt: false,
        lotSize: lotRuleFor(board).minQty,
        limitPctBp: fundLimitPctBp(name, str(fund.benchmark) || null),
        noPriceLimit: false,
        listDate: str(fund.list_date) || listedFromBar,
        delistDate: str(fund.delist_date) || null,
        sourceId: 'fund_basic',
      }
    } else {
      const symbolR = await db.execute({
        sql: 'SELECT name, industry_l1 FROM symbols WHERE code = ?',
        args: [symbolCode],
      })
      if (!symbolR.rows.length) {
        result.skipped.push({ symbolCode, reason: '缺少 symbols 元数据' })
        continue
      }
      const symbol = symbolR.rows[0]
      const name = str(symbol.name)
      if (!name) {
        result.skipped.push({ symbolCode, reason: '名称为空' })
        continue
      }
      const isSt = isStName(name)
      meta = {
        name,
        exchange: BOARD_EXCHANGE[board],
        board,
        // 库里只有一级行业名，没有行业代码；用它当分组键，行业集中度上限才生效。
        industryCode: str(symbol.industry_l1) || null,
        industryName: str(symbol.industry_l1) || null,
        isSt,
        lotSize: lotRuleFor(board).minQty,
        limitPctBp: priceLimitBpFor(board, isSt),
        noPriceLimit: false,
        listDate: listedFromBar,
        delistDate: null as string | null,
        sourceId: 'symbols',
      }
    }
    const metaHash = crypto.createHash('sha256').update(stableStringify(meta)).digest('hex')
    const existing = existingR.rows[0]
    result.symbols.push(symbolCode)

    if (existing && str(existing.meta_hash) === metaHash) {
      result.unchanged += 1
      continue
    }
    // 同日重复同步（如盘中补数后 listed_at 变化）不能先关闭再插入——同键 upsert 会把
    // valid_to 留在「昨天」，当天就没有有效版本。直接覆盖当日行即可。
    if (existing && str(existing.valid_from) !== input.tradeDate) {
      await db.execute({
        sql: `UPDATE paper_symbol_meta SET valid_to = ?
              WHERE symbol_code = ? AND valid_from = ? AND valid_to IS NULL`,
        args: [addCalendarDays(input.tradeDate, -1), symbolCode, str(existing.valid_from)],
      })
      result.closed += 1
    }
    await db.execute({
      sql: `INSERT INTO paper_symbol_meta
        (symbol_code, valid_from, valid_to, name, exchange, board, industry_code, industry_name,
         is_st, lot_size, limit_pct_bp, no_price_limit, listed_at, delisted_at, source_id, meta_hash)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(symbol_code, valid_from) DO UPDATE SET
          name = excluded.name, exchange = excluded.exchange, board = excluded.board,
          industry_code = excluded.industry_code, industry_name = excluded.industry_name,
          is_st = excluded.is_st, lot_size = excluded.lot_size,
          limit_pct_bp = excluded.limit_pct_bp, no_price_limit = excluded.no_price_limit,
          listed_at = excluded.listed_at, delisted_at = excluded.delisted_at,
          source_id = excluded.source_id, meta_hash = excluded.meta_hash,
          valid_to = NULL`,
      args: [
        symbolCode, input.tradeDate, meta.name, meta.exchange, meta.board, meta.industryCode,
        meta.industryName, meta.isSt ? 1 : 0, meta.lotSize, meta.limitPctBp,
        meta.noPriceLimit ? 1 : 0, meta.listDate, meta.delistDate, meta.sourceId, metaHash,
      ],
    })
    result.inserted += 1
  }
  return result
}
