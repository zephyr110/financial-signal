import { getDb } from '../db'
import { normalizeCode } from './codes'
import { dateShanghai, formatTime, thesisStatusLabel, todayShanghai } from './format'
import { liveQuoteWins, type BarStamp } from './live-price'
import { computePortfolio } from './portfolio'
import type {
  DocumentSummary,
  EvidenceItem,
  HealthStatus,
  JournalEntry,
  LeverageView,
  PortfolioView,
  SourceHealth,
  SourceRef,
  SourceTier,
  StockDetail,
  ThesisEvidenceView,
  ThesisView,
  TodayPayload,
  WatchlistItem,
} from './types'

type Row = Record<string, unknown>

function num(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 与 num 不同：脏文本返回 null，不能伪装成 0（否则会显示 +0.00%）。 */
function numOrNull(value: unknown): number | null {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function str(value: unknown, fallback = ''): string {
  return value == null ? fallback : String(value)
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function sourceTier(value: unknown): SourceTier {
  const n = Number(value)
  return (n === 0 || n === 1 || n === 2 || n === 3 ? n : 2) as SourceTier
}

function healthStatus(row: Row): HealthStatus {
  if (Number(row.is_demo) === 1) return 'demo'
  // 停用源是“还没接入”，不是运行异常；否则未配置的官方源会长期误报红点。
  if (Number(row.enabled) !== 1) return 'inactive'
  if (str(row.last_error) || num(row.consecutive_failures) > 0) return 'error'
  if (row.last_success_at) {
    const age = Date.now() - new Date(str(row.last_success_at)).getTime()
    return age <= 48 * 3600 * 1000 ? 'ok' : 'stale'
  }
  return 'stale'
}

function sourceRef(row: Row | undefined, sourceId: string, asOf: string): SourceRef {
  return {
    id: sourceId,
    name: str(row?.name, sourceId),
    tier: sourceTier(row?.tier),
    asOf,
    url: str(row?.base_url) || undefined,
  }
}

interface QuoteOverlay {
  price: number
  changePct: number | null
  source: SourceRef
  tradeTime: string
}

/** 每只代码的最新一条非示例盘中快照；来源统一取 source_registry 的登记信息。 */
function quoteOverlayMap(rows: unknown[], sourceMap: Map<string, Row>): Map<string, QuoteOverlay> {
  const quotes = new Map<string, QuoteOverlay>()
  for (const row of rows as Row[]) {
    const code = str(row.code)
    const price = num(row.price)
    if (!code || !(price > 0)) continue
    const sourceId = str(row.source_id)
    // 快照缺涨跌时用昨收现算；不能回退到上一交易日的日线涨跌
    const previousClose = numOrNull(row.previous_close)
    const reported = numOrNull(row.change_pct)
    const changePct = reported ?? (previousClose !== null && previousClose > 0
      ? round2(((price - previousClose) / previousClose) * 100)
      : null)
    const tradeTime = str(row.trade_time)
    // 来源芯片直接展示 asOf，ISO 原文对读者不可读
    const tradeLabel = tradeTime ? `${dateShanghai(tradeTime)} ${formatTime(tradeTime)}` : ''
    quotes.set(code, {
      price,
      changePct,
      source: sourceRef(sourceMap.get(sourceId), sourceId, tradeLabel),
      tradeTime,
    })
  }
  return quotes
}

function documentFromRow(row: Row, sourceMap: Map<string, Row>): DocumentSummary {
  const sourceId = str(row.source_id)
  const publishedAt = str(row.published_at)
  const metadata = parseJson<Record<string, unknown>>(row.metadata_json, {})
  return {
    id: str(row.id),
    title: str(row.title),
    issuer: str(row.issuer) || undefined,
    documentNo: str(row.document_no) || undefined,
    subjectCode: metadata.code ? String(metadata.code) : undefined,
    publishedAt,
    effectiveAt: str(row.effective_at) || undefined,
    status: str(row.status) || undefined,
    url: str(row.url) || undefined,
    source: sourceRef(sourceMap.get(sourceId), sourceId, publishedAt),
  }
}

function mapThesis(row: Row, evidence: ThesisEvidenceView[]): ThesisView {
  // 计数与卡片展示同源：一次扫描统计，中性证据两边都不算。
  let supportCount = 0
  let opposeCount = 0
  for (const item of evidence) {
    if (item.direction === 'support') supportCount += 1
    else if (item.direction === 'oppose') opposeCount += 1
  }
  return {
    id: str(row.id),
    code: str(row.code),
    name: str(row.name, str(row.code)),
    title: str(row.title),
    claim: str(row.claim),
    horizon: str(row.horizon),
    status: str(row.status) as ThesisView['status'],
    confidence: str(row.confidence) as ThesisView['confidence'],
    invalidation: parseJson<string[]>(row.invalidation_json, []),
    supportCount,
    opposeCount,
    lastReviewedAt: str(row.last_reviewed_at) || undefined,
    evidence,
  }
}

export async function getSourceHealth(): Promise<SourceHealth[]> {
  const db = await getDb()
  const res = await db.execute({
    sql: 'SELECT * FROM source_registry ORDER BY tier ASC, id ASC',
    args: [],
  })
  return (res.rows as unknown as Row[]).map((row) => ({
    id: str(row.id),
    name: str(row.name),
    tier: sourceTier(row.tier),
    status: healthStatus(row),
    lastSuccessAt: str(row.last_success_at) || undefined,
    message: str(row.last_error) || (Number(row.enabled) === 1 ? undefined : '尚未接入'),
  }))
}

export async function getTodayPayload(tradeDate?: string): Promise<TodayPayload | null> {
  const db = await getDb()
  const res = tradeDate
    ? await db.execute({
        sql: `SELECT payload_json FROM reports
              WHERE kind = 'daily_brief' AND subject_code = '' AND status = 'published'
                AND trade_date = ?
              ORDER BY version DESC LIMIT 1`,
        args: [tradeDate],
      })
    : await db.execute({
        sql: `SELECT payload_json FROM reports
              WHERE kind = 'daily_brief' AND subject_code = '' AND status = 'published'
              ORDER BY trade_date DESC, version DESC LIMIT 1`,
        args: [],
      })
  if (!res.rows[0]) return null
  return parseJson<TodayPayload | null>(res.rows[0].payload_json, null)
}

/** 最新已入库的交易日；判断“今日简报”是否具备数据时不能只看报告日期。 */
export async function getLatestMarketDate(): Promise<string | null> {
  const db = await getDb()
  // 示例数据不能抬高“最新交易日”，否则真实持仓会被误标旧价。
  const res = await db.execute({ sql: 'SELECT MAX(trade_date) AS d FROM market_overview WHERE is_demo = 0', args: [] })
  return res.rows[0]?.d ? String(res.rows[0].d) : null
}

export async function getLatestMarginDate(): Promise<string | null> {
  const db = await getDb()
  const res = await db.execute({
    sql: 'SELECT MAX(trade_date) AS d FROM margin_overview WHERE is_demo = 0 AND total_balance > 0',
    args: [],
  })
  return res.rows[0]?.d ? String(res.rows[0].d) : null
}

function trailingChange(values: number[], days: number): number | null {
  if (values.length <= days) return null
  const past = values[values.length - 1 - days]
  const latest = values[values.length - 1]
  if (!(past > 0)) return null
  return round2((latest / past - 1) * 100)
}

/**
 * 两融杠杆温度：最新余额、20 日趋势、近 3 年分位与融资买入占比。
 * 数据天然 T-1；滞后按交易日历两端覆盖计算，缺覆盖时只显示截至日期，不猜 T-N 或滞后。
 */
export async function getLeverageView(): Promise<LeverageView | null> {
  const db = await getDb()
  const [rowsRes, sourceRes, marketRes] = await Promise.all([
    db.execute({
      sql: `SELECT trade_date, financing_balance, securities_balance, total_balance,
                   financing_buy, circulating_mv, financing_pct
            FROM margin_overview
            WHERE is_demo = 0 AND total_balance > 0
            ORDER BY trade_date DESC LIMIT 800`,
      args: [],
    }),
    db.execute({ sql: 'SELECT * FROM source_registry WHERE id = ?', args: ['eastmoney_margin'] }),
    db.execute({
      sql: 'SELECT MAX(trade_date) AS d FROM market_overview WHERE is_demo = 0',
      args: [],
    }),
  ])
  const rows = (rowsRes.rows as unknown as Row[]).reverse()
  if (rows.length === 0) return null
  const latest = rows[rows.length - 1]
  const asOf = str(latest.trade_date)
  const marketDate = marketRes.rows[0]?.d ? String(marketRes.rows[0].d) : null

  const latestTotal = num(latest.total_balance)
  const latestCirculating = num(latest.circulating_mv)
  const latestRatio = latestCirculating > 0 && latestTotal > 0
    ? (latestTotal / latestCirculating) * 100
    : null
  const totalPctOfCirculating = latestRatio != null ? round2(latestRatio) : null
  const storedFinancingPct = Number(latest.financing_pct)
  const financingPctOfCirculating = Number.isFinite(storedFinancingPct) && storedFinancingPct > 0
    ? round2(storedFinancingPct)
    : latestCirculating > 0
      ? round2((num(latest.financing_balance) / latestCirculating) * 100)
      : null

  // 近 3 年分位：必须取到 3 年前的样本；不足 3 年或有效比值不足 120 个都不给分位。
  const cutoff = new Date(`${asOf}T00:00:00Z`)
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 3)
  const cutoffDate = cutoff.toISOString().slice(0, 10)
  const coversCutoff = rows.some((row) => str(row.trade_date) < cutoffDate)
  const ratios: number[] = []
  for (const row of rows) {
    if (str(row.trade_date) < cutoffDate) continue
    const circ = num(row.circulating_mv)
    const total = num(row.total_balance)
    if (circ > 0 && total > 0) ratios.push((total / circ) * 100)
  }
  const percentile3y = coversCutoff && ratios.length >= 120 && latestRatio != null
    ? Math.round((ratios.filter((value) => value <= latestRatio + 1e-9).length / ratios.length) * 100)
    : null

  const balances = rows.map((row) => num(row.total_balance))
  const financingBuys = rows.map((row) => num(row.financing_buy))
  const latestBuy = num(latest.financing_buy)
  const priorBuys = financingBuys.slice(-21, -1)
  const financingBuy20dAvg = priorBuys.length >= 20
    ? round2(priorBuys.reduce((sum, value) => sum + value, 0) / priorBuys.length)
    : null
  const financingBuyVs20dAvg = financingBuy20dAvg != null && financingBuy20dAvg > 0
    ? round2((latestBuy / financingBuy20dAvg - 1) * 100)
    : null

  // 成交额必须与两融同日，宁可显示“—”也不混用相邻交易日。
  const turnoverRes = await db.execute({
    sql: 'SELECT turnover_json FROM market_overview WHERE trade_date = ? AND is_demo = 0',
    args: [asOf],
  })
  const turnover = parseJson<{ value?: unknown }>(turnoverRes.rows[0]?.turnover_json, {})
  const turnoverValue = Number(turnover.value)
  const financingBuyRatio = Number.isFinite(turnoverValue) && turnoverValue > 0
    ? round2((latestBuy / turnoverValue) * 100)
    : null

  let asOfLag: number | null = null
  if (marketDate) {
    if (marketDate === asOf) {
      asOfLag = 0
    } else if (marketDate > asOf) {
      const coverage = await db.execute({
        sql: `SELECT COUNT(*) AS total,
                     COALESCE(SUM(CASE WHEN is_open = 1 THEN 1 ELSE 0 END), 0) AS open,
                     COALESCE(SUM(CASE WHEN trade_date = ? AND is_open = 1 THEN 1 ELSE 0 END), 0) AS has_asof,
                     COALESCE(SUM(CASE WHEN trade_date = ? AND is_open = 1 THEN 1 ELSE 0 END), 0) AS has_market
              FROM trading_calendar WHERE trade_date >= ? AND trade_date <= ?`,
        args: [asOf, marketDate, asOf, marketDate],
      })
      // 两端都在日历里才敢算 T-N；缺任一端就留空，别把部分日历当成完整覆盖。
      const covered = Number(coverage.rows[0]?.total || 0) > 0
        && Number(coverage.rows[0]?.has_asof || 0) > 0
        && Number(coverage.rows[0]?.has_market || 0) > 0
      asOfLag = covered ? Math.max(0, Number(coverage.rows[0]?.open || 0) - 1) : null
    }
  }
  // 日历缺覆盖时不猜滞后；只显示截至日期，避免长假被误标为“数据滞后”。
  const stale = asOfLag != null && asOfLag > 1

  const securities = num(latest.securities_balance)
  return {
    asOf,
    asOfLag,
    totalBalance: latestTotal,
    financingBalance: num(latest.financing_balance),
    securitiesBalance: securities,
    securitiesSharePct: latestTotal > 0 ? round2((securities / latestTotal) * 100) : null,
    totalPctOfCirculating,
    financingPctOfCirculating,
    percentile3y,
    change5d: trailingChange(balances, 5),
    change20d: trailingChange(balances, 20),
    financingBuy: latestBuy,
    financingBuy20dAvg,
    financingBuyVs20dAvg,
    financingBuyRatio,
    series: rows.slice(-20).map((row) => ({
      date: str(row.trade_date),
      value: num(row.total_balance),
    })),
    stale,
    source: sourceRef(sourceRes.rows[0], 'eastmoney_margin', asOf),
  }
}

export async function getWatchlist(options: { live?: boolean } = {}): Promise<WatchlistItem[]> {
  const db = await getDb()
  const quotesPromise = options.live === true
    ? db.execute({
        // 相关子查询走 (code, trade_time) 主键，避免把整张快照表 GROUP BY 一遍
        sql: `SELECT q.code, q.price, q.previous_close, q.change_pct, q.trade_time, q.source_id
              FROM realtime_quotes q
              JOIN watchlist_items w ON w.code = q.code
              WHERE q.is_demo = 0
                AND q.trade_time = (
                  SELECT MAX(q2.trade_time) FROM realtime_quotes q2
                  WHERE q2.code = q.code AND q2.is_demo = 0
                )`,
        args: [],
      })
    : Promise.resolve(null)
  const [itemsRes, barsRes, thesisRes, sourcesRes, symbolsRes, backfillRes, quotesRes] = await Promise.all([
    db.execute({ sql: 'SELECT code, note, created_at FROM watchlist_items ORDER BY created_at', args: [] }),
    db.execute({
      sql: `SELECT code, trade_date, close, source_id, fetched_at, is_demo
            FROM (
              SELECT b.code, b.trade_date, b.close, b.source_id, b.fetched_at, b.is_demo,
                     ROW_NUMBER() OVER (PARTITION BY b.code ORDER BY b.trade_date DESC) AS rn
              FROM market_bars b JOIN watchlist_items w ON w.code = b.code
              WHERE b.adjust_type = 'raw'
            )
            WHERE rn <= 20
            ORDER BY code, trade_date ASC`,
      args: [],
    }),
    db.execute({
      // 同一标的多条论点时取最近更新的一条，与个股页的口径一致。
      sql: `SELECT code, status FROM (
              SELECT code, status,
                     ROW_NUMBER() OVER (PARTITION BY code ORDER BY updated_at DESC, id DESC) AS rn
              FROM theses
            ) WHERE rn = 1`,
      args: [],
    }),
    db.execute({ sql: 'SELECT * FROM source_registry', args: [] }),
    db.execute({ sql: 'SELECT code, name, industry_l1 FROM symbols', args: [] }),
    // 补库任务没有单独的状态表；取最近一批按代码去重即可。
    db.execute({
      sql: `SELECT params_json, status FROM tasks
            WHERE type = 'market_backfill'
            ORDER BY created_at DESC, rowid DESC LIMIT 500`,
      args: [],
    }),
    quotesPromise,
  ])

  const barsByCode = new Map<string, Row[]>()
  for (const row of barsRes.rows as unknown as Row[]) {
    const list = barsByCode.get(str(row.code)) || []
    list.push(row)
    barsByCode.set(str(row.code), list)
  }
  const sourceMap = new Map((sourcesRes.rows as unknown as Row[]).map((row) => [str(row.id), row]))
  const nameMap = new Map((symbolsRes.rows as unknown as Row[]).map((row) => [str(row.code), str(row.name)]))
  const industryMap = new Map(
    (symbolsRes.rows as unknown as Row[])
      .filter((row) => row.industry_l1 != null && str(row.industry_l1).trim())
      .map((row) => [str(row.code), str(row.industry_l1)]),
  )
  const thesisMap = new Map((thesisRes.rows as unknown as Row[]).map((row) => [str(row.code), str(row.status)]))
  const backfillMap = new Map<string, NonNullable<WatchlistItem['backfill']>>()
  const seenBackfill = new Set<string>()
  for (const row of backfillRes.rows as unknown as Row[]) {
    const code = str(parseJson<Record<string, unknown>>(row.params_json, {}).code)
    if (!code || seenBackfill.has(code)) continue
    seenBackfill.add(code)
    const status = str(row.status)
    if (status === 'queued' || status === 'running' || status === 'failed') {
      backfillMap.set(code, status)
    }
  }

  const quoteMap = quotesRes ? quoteOverlayMap(quotesRes.rows, sourceMap) : new Map<string, QuoteOverlay>()
  const today = todayShanghai()

  return (itemsRes.rows as unknown as Row[]).map((item) => {
    const code = str(item.code)
    const bars = (barsByCode.get(code) || []).slice(-20)
    const last = bars[bars.length - 1]
    const closes = bars.map((row) => num(row.close))
    const prev = closes.length > 1 ? closes[closes.length - 2] : null
    const closePrice = closes.length > 0 ? closes[closes.length - 1] : null
    const closeChangePct = closePrice !== null && prev && prev > 0 ? round2(((closePrice - prev) / prev) * 100) : null
    const barStamp = last
      ? { tradeDate: str(last.trade_date), fetchedAt: str(last.fetched_at) }
      : undefined
    const quote = quoteMap.get(code)
    const liveQuote = quote && liveQuoteWins(barStamp, quote, today) ? quote : null
    const sourceId = last ? str(last.source_id) : null
    return {
      code,
      name: nameMap.get(code) || code,
      industry: industryMap.get(code),
      price: liveQuote ? liveQuote.price : closePrice,
      changePct: liveQuote ? liveQuote.changePct : closeChangePct,
      // 界面要区分盘中快照与收盘价，不能只给一个价格
      priceDate: liveQuote
        ? dateShanghai(liveQuote.tradeTime)
        : last ? str(last.trade_date) : undefined,
      priceAt: liveQuote ? liveQuote.tradeTime : undefined,
      sparkline: closes,
      note: str(item.note) || undefined,
      thesisStatus: thesisMap.get(code) as WatchlistItem['thesisStatus'],
      source: liveQuote
        ? liveQuote.source
        : last && sourceId ? sourceRef(sourceMap.get(sourceId), sourceId, str(last.trade_date)) : undefined,
      backfill: backfillMap.get(code),
    }
  })
}

export async function getPortfolio(options: { live?: boolean } = {}): Promise<PortfolioView> {
  const db = await getDb()
  const live = options.live === true
  const accountRes = await db.execute({
    // 示例账户只作沙箱；用户一旦录入真实持仓，组合应切到非示例账户，绝不混算。
    sql: `SELECT * FROM portfolio_accounts
          ORDER BY CASE WHEN id = 'demo-account' THEN 1 ELSE 0 END, created_at
          LIMIT 1`,
    args: [],
  })
  const account = accountRes.rows[0] as Row | undefined
  if (!account) {
    return computePortfolio({ positions: [], prices: {} })
  }
  const accountId = str(account.id)

  // 示例账户只跑示例数据；盘中快照覆盖仅用于真实持仓，且调用方要按部署能力传 live。
  const quotesPromise = live && accountId !== 'demo-account'
    ? db.execute({
        sql: `SELECT q.code, q.price, q.change_pct, q.trade_time, q.source_id
              FROM realtime_quotes q
              JOIN positions p ON p.code = q.code AND p.account_id = ? AND p.shares > 0
              WHERE q.is_demo = 0
                AND q.trade_time = (
                  SELECT MAX(q2.trade_time) FROM realtime_quotes q2
                  WHERE q2.code = q.code AND q2.is_demo = 0
                )`,
        args: [accountId],
      })
    : Promise.resolve(null)

  const [positionsRes, barsRes, symbolsRes, sourcesRes, quotesRes, latestTradeDate] = await Promise.all([
    db.execute({
      sql: 'SELECT code, shares, avg_cost_cents FROM positions WHERE account_id = ? AND shares > 0',
      args: [accountId],
    }),
    db.execute({
      // 只取本账户持仓代码的最新价；全市场聚合会白读整库且让 isDemo 被无关行污染。
      sql: `SELECT b.code, b.close, b.trade_date, b.source_id, b.fetched_at, b.is_demo
            FROM market_bars b
            JOIN (
              SELECT b2.code, MAX(b2.trade_date) AS md
              FROM market_bars b2
              JOIN positions p ON p.code = b2.code
              WHERE b2.adjust_type = 'raw' AND p.account_id = ? AND p.shares > 0
              GROUP BY b2.code
            ) latest ON latest.code = b.code AND latest.md = b.trade_date
            WHERE b.adjust_type = 'raw'`,
      args: [accountId],
    }),
    db.execute({ sql: 'SELECT code, name, industry_l1 FROM symbols', args: [] }),
    db.execute({ sql: 'SELECT * FROM source_registry', args: [] }),
    quotesPromise,
    getLatestMarketDate(),
  ])

  const prices: Record<string, number> = {}
  const sources: Record<string, SourceRef> = {}
  const priceDates: Record<string, string> = {}
  const priceAts: Record<string, string> = {}
  const barStamps = new Map<string, BarStamp>()
  let isDemo = accountId === 'demo-account'
  const sourceMap = new Map((sourcesRes.rows as unknown as Row[]).map((row) => [str(row.id), row]))
  for (const row of barsRes.rows as unknown as Row[]) {
    const code = str(row.code)
    prices[code] = num(row.close)
    barStamps.set(code, { tradeDate: str(row.trade_date), fetchedAt: str(row.fetched_at) })
    const sourceId = str(row.source_id)
    sources[code] = sourceRef(sourceMap.get(sourceId), sourceId, str(row.trade_date))
    isDemo = isDemo || Number(row.is_demo) === 1
  }
  // priceDates 从 barStamps 派生，避免日线日期维护两份；实时覆盖只改价格日期。
  for (const [code, stamp] of barStamps) priceDates[code] = stamp.tradeDate
  if (quotesRes) {
    const today = todayShanghai()
    for (const [code, quote] of quoteOverlayMap(quotesRes.rows, sourceMap)) {
      if (!liveQuoteWins(barStamps.get(code), quote, today)) continue
      prices[code] = quote.price
      // liveQuoteWins 已保证 tradeTime 可解析出上海日期，无需回退 today
      priceDates[code] = dateShanghai(quote.tradeTime)
      priceAts[code] = quote.tradeTime
      sources[code] = quote.source
    }
  }
  const names: Record<string, string> = {}
  const industries: Record<string, string> = {}
  for (const row of symbolsRes.rows as unknown as Row[]) {
    names[str(row.code)] = str(row.name)
    industries[str(row.code)] = str(row.industry_l1) || '未分类'
  }
  const positions = (positionsRes.rows as unknown as Row[]).map((row) => ({
    code: str(row.code),
    shares: num(row.shares),
    avgCostCents: num(row.avg_cost_cents),
  }))

  return computePortfolio({ positions, prices, names, industries, sources, priceDates, priceAts, latestTradeDate, isDemo })
}

export async function getTheses(): Promise<ThesisView[]> {
  const db = await getDb()
  const [res, evidenceRes] = await Promise.all([
    db.execute({
      sql: `SELECT t.*, s.name
            FROM theses t
            LEFT JOIN symbols s ON s.code = t.code
            ORDER BY t.updated_at DESC`,
      args: [],
    }),
    db.execute({
      sql: `SELECT id, thesis_id, direction, summary, source_document_id, observed_at
            FROM thesis_evidence ORDER BY id ASC`,
      args: [],
    }),
  ])
  const evidenceByThesis = new Map<string, ThesisEvidenceView[]>()
  for (const row of evidenceRes.rows as unknown as Row[]) {
    const list = evidenceByThesis.get(str(row.thesis_id)) || []
    list.push({
      id: num(row.id),
      direction: str(row.direction) as ThesisEvidenceView['direction'],
      summary: str(row.summary),
      sourceDocumentId: str(row.source_document_id) || undefined,
      observedAt: str(row.observed_at),
    })
    evidenceByThesis.set(str(row.thesis_id), list)
  }
  return (res.rows as unknown as Row[]).map((row) => (
    mapThesis(row, evidenceByThesis.get(str(row.id)) || [])
  ))
}

export async function getJournal(limit = 20): Promise<JournalEntry[]> {
  const db = await getDb()
  const res = await db.execute({
    sql: 'SELECT * FROM journal_entries ORDER BY entry_date DESC, id DESC LIMIT ?',
    args: [Math.max(1, Math.min(100, Number.isFinite(limit) ? Math.floor(limit) : 20))],
  })
  return (res.rows as unknown as Row[]).map((row) => ({
    id: num(row.id),
    entryDate: str(row.entry_date),
    code: str(row.code) || undefined,
    action: str(row.action),
    reason: str(row.reason),
    outcomeNote: str(row.outcome_note) || undefined,
    createdAt: str(row.created_at),
  }))
}

export async function getStockDetail(
  inputCode: string,
  options: { live?: boolean } = {},
): Promise<StockDetail | null> {
  // 模型常从名称直接给 6 位代码，而 symbols.code 统一带 .SH/.SZ/.BJ 后缀
  const code = normalizeCode(inputCode)
  if (!code) return null
  const db = await getDb()
  const symbolRes = await db.execute({ sql: 'SELECT * FROM symbols WHERE code = ?', args: [code] })
  const symbol = symbolRes.rows[0] as Row | undefined
  if (!symbol) return null
  const quotePromise = options.live === true
    ? db.execute({
        sql: `SELECT code, price, previous_close, change_pct, trade_time, source_id
              FROM realtime_quotes
              WHERE code = ? AND is_demo = 0
              ORDER BY trade_time DESC LIMIT 1`,
        args: [code],
      })
    : Promise.resolve(null)
  const [barsRes, docsRes, sourcesRes, theses, quoteRes] = await Promise.all([
    db.execute({
      sql: `SELECT trade_date, close, source_id, fetched_at, is_demo FROM market_bars
            WHERE code = ? AND adjust_type = 'raw'
            ORDER BY trade_date DESC LIMIT 60`,
      args: [code],
    }),
    db.execute({
      sql: `SELECT * FROM source_documents
            WHERE (json_valid(metadata_json) AND json_extract(metadata_json, '$.code') = ?)
               OR issuer = ?
            ORDER BY published_at DESC LIMIT 10`,
      args: [code, str(symbol.name)],
    }),
    db.execute({ sql: 'SELECT * FROM source_registry', args: [] }),
    getTheses(),
    quotePromise,
  ])

  const sourceMap = new Map((sourcesRes.rows as unknown as Row[]).map((row) => [str(row.id), row]))
  const bars = (barsRes.rows as unknown as Row[]).reverse()
  const closes = bars.map((row) => num(row.close))
  const last = bars[bars.length - 1]
  const lastSourceId = last ? str(last.source_id) : null
  const source = last && lastSourceId
    ? sourceRef(sourceMap.get(lastSourceId), lastSourceId, str(last.trade_date))
    : undefined
  const closePrice = closes.length > 0 ? closes[closes.length - 1] : null
  const prev = closes.length > 1 ? closes[closes.length - 2] : null
  const closeChangePct = closePrice !== null && prev && prev > 0
    ? round2(((closePrice - prev) / prev) * 100)
    : null
  // 晚于日线的盘中快照覆盖价格与涨跌；证据里的“收盘”仍用日线口径。
  let price = closePrice
  let changePct = closeChangePct
  // asOf 说数据日期；fetched_at 是入库时间，回补老行情时会把三周前的收盘说成“今天更新”。
  let asOf = last ? str(last.trade_date) : ''
  let priceSource: SourceRef | undefined
  if (quoteRes && quoteRes.rows[0]) {
    const quote = quoteOverlayMap(quoteRes.rows, sourceMap).get(code)
    const lastBar = last
      ? { tradeDate: str(last.trade_date), fetchedAt: str(last.fetched_at) }
      : undefined
    if (quote && liveQuoteWins(lastBar, quote, todayShanghai())) {
      price = quote.price
      changePct = quote.changePct
      asOf = quote.tradeTime
      priceSource = quote.source
    }
  }
  const thesis = theses.find((item) => item.code === code)
  const documents = (docsRes.rows as unknown as Row[]).map((row) => documentFromRow(row, sourceMap))
  const isDemo = bars.some((row) => Number(row.is_demo) === 1)
    || documents.some((doc) => doc.source.name.includes('示例'))

  const evidence: EvidenceItem[] = []
  if (closePrice !== null && closeChangePct !== null && source) {
    evidence.push({
      id: `fact:stock:${code}`,
      kind: 'fact',
      label: `${str(symbol.name)}收盘 ${closePrice.toFixed(2)}，${closeChangePct >= 0 ? '+' : ''}${closeChangePct.toFixed(2)}%`,
      value: closePrice.toFixed(2),
      source,
    })
  }
  if (documents[0]) {
    evidence.push({
      id: `document:${documents[0].id}`,
      kind: 'fact',
      label: documents[0].title,
      source: documents[0].source,
    })
  }
  if (thesis) {
    evidence.push({
      id: 'inference:thesis',
      kind: 'inference',
      label: `论点「${thesis.title}」当前状态：${thesisStatusLabel(thesis.status)}；支持 ${thesis.supportCount} 条，反证 ${thesis.opposeCount} 条。`,
    })
    evidence.push({
      id: 'conclusion:thesis',
      kind: 'conclusion',
      label: '下一步逐条复核失效条件，不因单日价格改变论点。',
    })
  }

  return {
    code,
    name: str(symbol.name),
    exchange: str(symbol.exchange),
    industry: str(symbol.industry_l1) || '未分类',
    price,
    changePct,
    asOf,
    priceSource,
    bars: bars.map((row) => ({ date: str(row.trade_date), close: num(row.close) })),
    evidence,
    documents,
    thesis,
    isDemo,
  }
}
