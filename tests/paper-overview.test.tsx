import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type {
  PaperSummary,
  PaperSummaryAccount,
  PaperSummaryCard,
  PaperSummaryFill,
} from '@/lib/paper/summary'
import { PaperOverview } from '@/components/paper/paper-overview'

function account(overrides: Partial<PaperSummaryAccount> = {}): PaperSummaryAccount {
  return {
    id: 'acc-user',
    kind: 'user',
    name: '主账户',
    status: 'active',
    isDemo: false,
    initialCashCents: 50_000_000,
    cashCents: 41_010_663,
    frozenCashCents: 0,
    cumulativeReturnBp: 11,
    positions: [],
    nav: {
      tradeDate: '2026-12-03',
      cashCents: 41_010_663,
      frozenCashCents: 0,
      marketValueCents: 9_042_000,
      totalEquityCents: 50_052_663,
      dailyReturnBp: 11,
      drawdownBp: 0,
      quality: 'pass',
    },
    risk: {
      killSwitch: false,
      killReason: null,
      killSince: null,
      dataQuality: 'pass',
      missingPriceSince: null,
      releaseAfterDate: null,
    },
    ...overrides,
  }
}

function card(overrides: Partial<PaperSummaryCard> = {}): PaperSummaryCard {
  return {
    id: 'card-1',
    tradeDate: '2026-12-03',
    symbolCode: '603019.SH',
    symbolName: '中科曙光',
    stance: 'candidate',
    status: 'active',
    thesis: '收盘站上均线，量能温和放大',
    triggerPriceCents: 8_170,
    stopPriceCents: 7_800,
    maxPositionPctBp: 2_000,
    confidenceScore: 82,
    expiresAt: null,
    ...overrides,
  }
}

function fill(overrides: Partial<PaperSummaryFill> = {}): PaperSummaryFill {
  return {
    id: 'fill-1',
    orderId: 'ord-1',
    symbolCode: '603019.SH',
    symbolName: '中科曙光',
    side: 'buy',
    qty: 1_100,
    priceCents: 8_170,
    totalFeesCents: 2_337,
    tradeDate: '2026-12-03',
    priceBasis: 'official_daily_open',
    ...overrides,
  }
}

function summary(): PaperSummary {
  const user = account()
  return {
    setupRequired: false,
    generatedAt: '2026-12-03T01:00:00.000Z',
    today: {
      tradeDate: '2026-12-03',
      isTradingDay: true,
      now: '08:30',
      cutoffAt: '09:15',
      action: 'hold',
      headline: '今天不用动：没有待确认的卡或在途委托',
      todos: [{ kind: 'info', label: '今天没有待办' }],
    },
    experiment: {
      id: 'exp-1',
      name: 'L1 前向纸面',
      protocolVersion: 'v1',
      policyVersion: 'v1',
      protocolHash: 'hash',
      benchmarkCode: 'H00300',
      initialCashCents: 50_000_000,
      status: 'active',
      startedAt: '2026-12-01T00:00:00.000Z',
      plannedEndAt: null,
      endedAt: null,
      validDays: 3,
      pauseReason: null,
      resetCount: 0,
      resetOf: null,
      protocol: {},
      baseline: {},
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    accounts: [
      user,
      account({
        id: 'acc-shadow',
        kind: 'shadow',
        name: '影子账户',
        cashCents: 50_000_000,
        nav: {
          ...user.nav!,
          cashCents: 50_000_000,
          marketValueCents: 0,
          totalEquityCents: 50_000_000,
          dailyReturnBp: null,
        },
      }),
    ],
    nav: { latest: user.nav, series: [] },
    metrics: null,
    metricsError: null,
    gates: null,
    gatesError: null,
    cards: {
      latestTradeDate: '2026-12-03',
      pendingToday: 0,
      pendingFuture: 0,
      items: [],
    },
    orders: { recent: [], openCount: 0, counts: {} },
    fills: { recent: [], todayCount: 0 },
    reconciliation: { user: null, shadow: null, allPass: false },
    reviews: { daily: null, weekly: null },
    history: [],
    recentExperiments: [],
  }
}

describe('PaperOverview', () => {
  it('截止前有候选时给出确认 CTA 与确认按钮', () => {
    const data = summary()
    data.today = { ...data.today, action: 'review_cards', headline: '今天有 1 张卡等你决定（09:15 截止）' }
    data.cards = { ...data.cards, pendingToday: 1, items: [card()] }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByRole('link', { name: /确认决策卡 · 1 张/ })).toHaveAttribute('href', '#paper-cards')
    expect(screen.getByRole('heading', { name: '决策卡 · 1 张待确认' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认买入' })).toBeInTheDocument()
    expect(screen.queryByText('今日确认已截止（09:15）。')).not.toBeInTheDocument()
  })

  it('截止后不渲染确认按钮，并说明只作观察', () => {
    const data = summary()
    data.today = { ...data.today, action: 'hold', now: '10:00', headline: '今天确认已截止：1 张卡未确认，只作观察' }
    data.cards = { ...data.cards, pendingToday: 1, items: [card()] }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByRole('link', { name: '查看未确认卡 · 1 张' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '确认买入' })).not.toBeInTheDocument()
    expect(screen.getByText('今日确认已截止（09:15）。')).toBeInTheDocument()
  })

  it('主账户风控停牌时隐藏确认入口', () => {
    const data = summary()
    const user = account({ risk: { ...account().risk, killSwitch: true, killReason: '测试停牌' } })
    data.accounts = [user, data.accounts[1]]
    data.today = { ...data.today, action: 'blocked', headline: '风控停牌：先修复数据或风控问题，今天不产生新决策' }
    data.cards = { ...data.cards, pendingToday: 1, items: [card()] }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByRole('link', { name: '查看决策卡 · 1 张' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '确认买入' })).not.toBeInTheDocument()
    expect(screen.getByText('主账户风控停牌或数据失败，确认会被拒绝。')).toBeInTheDocument()
    expect(screen.getByText('主账户风控停牌中，确认会被拒绝')).toBeInTheDocument()
  })

  it('明日候选不在今天提前确认', () => {
    const data = summary()
    data.today = { ...data.today, now: '20:00', headline: '明天再看' }
    data.cards = {
      ...data.cards,
      latestTradeDate: '2026-12-04',
      pendingFuture: 1,
      items: [card({ tradeDate: '2026-12-04' })],
    }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByRole('link', { name: /查看候选卡 · 1 张/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '确认买入' })).not.toBeInTheDocument()
    expect(screen.getByText('明日开盘，09:15 前确认。')).toBeInTheDocument()
  })

  it('成交行显示成交额、费用与含费成本', () => {
    const data = summary()
    data.fills = { recent: [fill()], todayCount: 1 }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText('成交价 ¥81.70')).toBeInTheDocument()
    expect(screen.getByText('成交额 ¥89,870.00')).toBeInTheDocument()
    expect(screen.getByText('费用 ¥23.37')).toBeInTheDocument()
    expect(screen.getByText('含费成本 ¥81.72/股')).toBeInTheDocument()
  })

  it('数据质量失败时风控标签不再显示正常', () => {
    const data = summary()
    data.accounts = [account({ risk: { ...account().risk, dataQuality: 'fail' } })]
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getAllByText('数据失败').length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByText('正常')).not.toBeInTheDocument()
  })

  it('审计折叠的摘要能提示对账异常，展开后才挂载内容', () => {
    const data = summary()
    data.reconciliation = {
      user: null,
      shadow: {
        accountId: 'acc-shadow',
        kind: 'shadow',
        tradeDate: '2026-12-03',
        status: 'missing_price',
        mismatchCents: 0,
        diffs: null,
        createdAt: '2026-12-03T08:30:00.000Z',
      },
      allPass: false,
    }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText(/对账：影子账户 缺价挂起/)).toBeInTheDocument()
    expect(screen.queryByText('风险状态')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '审计与实验协议' }))
    expect(screen.getByText('风险状态')).toBeInTheDocument()
  })
})
