import { formatShortDate } from './format'
import type { PortfolioRisk, PortfolioView, PositionInput, PositionView, SourceRef } from './types'

export interface PortfolioComputeInput {
  positions: PositionInput[]
  prices: Record<string, number>
  names?: Record<string, string>
  industries?: Record<string, string>
  sources?: Record<string, SourceRef>
  /** 每个代码计价所用的行情日期。 */
  priceDates?: Record<string, string>
  /** 盘中快照的成交时间；回退收盘价时无对应键。 */
  priceAts?: Record<string, string>
  /** 全市场最新交易日；早于它的价格会被标记为旧价。 */
  latestTradeDate?: string | null
  isDemo?: boolean
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** 持仓计算只用整数分：避免 1.005 之类的浮点尾差进入展示与风险判断。 */
export function computePortfolio(input: PortfolioComputeInput): PortfolioView {
  const active = input.positions.filter((p) => p.shares > 0)
  const rows: PositionView[] = []
  const missingCodes: string[] = []
  let totalValue = 0
  let costBasis = 0
  let totalPnl = 0

  for (const p of active) {
    const rawPrice = input.prices[p.code]
    const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null
    const cost = p.avgCostCents * p.shares
    if (price === null) {
      missingCodes.push(p.code)
      rows.push({
        code: p.code,
        name: input.names?.[p.code] || p.code,
        shares: p.shares,
        avgCost: p.avgCostCents / 100,
        price: null,
        marketValue: 0,
        pnl: 0,
        pnlPct: null,
        weight: 0,
        industry: input.industries?.[p.code] || '未分类',
        source: input.sources?.[p.code],
      })
      continue
    }
    const marketValue = Math.round(price * 100) * p.shares
    const pnl = marketValue - cost
    const priceDate = input.priceDates?.[p.code] || undefined
    // 旧价仍计入市值，但必须显式标记，否则读者会把过时市值当成最新
    const stalePrice = Boolean(priceDate && input.latestTradeDate && priceDate < input.latestTradeDate)
    totalValue += marketValue
    totalPnl += pnl
    costBasis += cost
    rows.push({
      code: p.code,
      name: input.names?.[p.code] || p.code,
      shares: p.shares,
      avgCost: p.avgCostCents / 100,
      price,
      marketValue,
      pnl,
      pnlPct: cost > 0 ? round2((pnl / cost) * 100) : null,
      weight: 0,
      industry: input.industries?.[p.code] || '未分类',
      source: input.sources?.[p.code],
      priceDate,
      priceAt: input.priceAts?.[p.code],
      stalePrice,
    })
  }

  for (const row of rows) {
    row.weight = totalValue > 0 ? round2((row.marketValue / totalValue) * 100) : 0
  }
  rows.sort((a, b) => b.marketValue - a.marketValue)

  const byIndustry = new Map<string, number>()
  for (const row of rows) {
    if (row.marketValue <= 0) continue
    byIndustry.set(row.industry, (byIndustry.get(row.industry) || 0) + row.marketValue)
  }
  const exposure = [...byIndustry.entries()]
    .map(([industry, value]) => ({
      industry,
      weight: totalValue > 0 ? round2((value / totalValue) * 100) : 0,
    }))
    .sort((a, b) => b.weight - a.weight)

  const concentration = round2(rows.slice(0, 3).reduce((sum, row) => sum + row.weight, 0))
  const risks: PortfolioRisk[] = []

  if (rows.length === 0) {
    risks.push({ level: 'info', title: '尚未录入持仓', detail: '录入后可查看暴露、集中度与论点关联。' })
  }
  if (missingCodes.length > 0) {
    risks.push({
      level: 'warn',
      title: `${missingCodes.length} 只持仓缺少最新价`,
      detail: `${missingCodes.join('、')} 未计入市值与盈亏；请先补齐行情再判断仓位。`,
    })
  }
  const staleRows = rows.filter((row) => row.stalePrice)
  if (staleRows.length > 0) {
    risks.push({
      level: 'warn',
      title: `${staleRows.length} 只持仓按旧行情计价`,
      detail: `${staleRows.map((row) => `${row.name}（${row.priceDate ? formatShortDate(row.priceDate) : '日期缺失'}）`).join('、')} 早于最新交易日 ${input.latestTradeDate}，市值与盈亏未反映之后的变化。`,
    })
  }
  const top = rows[0]
  if (top && top.weight > 40) {
    risks.push({
      level: 'warn',
      title: `${top.name} 单票权重 ${top.weight.toFixed(1)}%`,
      detail: '单一持仓超过 40%，个股事件会主导组合波动。这是风险提示，不是买卖建议。',
    })
  }
  const topIndustry = exposure[0]
  if (topIndustry && topIndustry.weight > 60 && exposure.length > 0) {
    risks.push({
      level: 'warn',
      title: `${topIndustry.industry} 暴露 ${topIndustry.weight.toFixed(1)}%`,
      detail: '行业集中度高，行业级政策或景气变化会同时影响多只持仓。',
    })
  }

  return {
    totalValue,
    costBasis,
    totalPnl,
    totalPnlPct: costBasis > 0 ? round2((totalPnl / costBasis) * 100) : null,
    positions: rows,
    exposure,
    concentration,
    risks,
    isDemo: Boolean(input.isDemo),
  }
}
