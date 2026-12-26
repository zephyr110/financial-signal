import { cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { PaperMetricsReport } from '@/lib/paper/metrics'
import type {
  PaperSummary,
  PaperSummaryAccount,
  PaperSummaryAgentDecision,
  PaperSummaryFill,
} from '@/lib/paper/summary'

// jsdom 没有布局尺寸，给 ChartContainer 里的 ResponsiveContainer 一个固定画布。
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) =>
      isValidElement(children)
        ? cloneElement(children as ReactElement<{ width?: number; height?: number }>, {
            width: 680,
            height: 240,
          })
        : children,
  }
})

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
    equityCents: 50_052_663,
    cumulativeReturnBp: 11,
    positions: [
      {
        symbolCode: '603019.SH',
        symbolName: '中科曙光',
        totalQty: 1_100,
        availableQty: 1_100,
        frozenQty: 0,
        avgCostCents: 8_172,
        remainingCostCents: 8_989_337,
        priceCents: 8_220,
        priceDate: '2026-12-03',
        priceAt: null,
        stalePrice: false,
        marketValueCents: 9_042_000,
        unrealizedCents: 52_800,
        unrealizedPct: 0.59,
        weightPct: 18.1,
      },
    ],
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
    tradeDate: '2026-12-02',
    priceBasis: 'official_daily_open',
    ...overrides,
  }
}

function decision(overrides: Partial<PaperSummaryAgentDecision> = {}): PaperSummaryAgentDecision {
  return {
    id: 'dec-1',
    decidedForDate: '2026-12-02',
    symbolCode: '603019.SH',
    symbolName: '中科曙光',
    action: 'buy',
    conviction: 72,
    plannedQty: 1_100,
    plannedPriceCents: 8_200,
    stopPriceCents: 8_000,
    status: 'executed',
    statusReason: null,
    thesis: '唯一同时站上 MA20 与 MA60 的算力标的',
    evidence: ['收盘站上 MA20 与 MA60', '行业资金净流入连续 3 日'],
    counterEvidence: ['成交量低于 20 日均量'],
    invalidation: '收盘跌破 MA20 或量能继续萎缩',
    fill: { priceCents: 8_170, qty: 1_100, grossCents: 8_987_000, totalFeesCents: 2_337 },
    ...overrides,
  }
}

function metricsReport(overrides: Partial<PaperMetricsReport> = {}): PaperMetricsReport {
  const baseUser = {
    kind: 'user' as const,
    startDate: '2026-11-23',
    endDate: '2026-12-03',
    validDays: 9,
    startEquityCents: 50_000_000,
    endEquityCents: 50_052_663,
    returnBp: 11,
    annualizedReturnBp: null,
    maxDrawdownBp: 0,
    sharpe: null,
    sortino: null,
    averageEquityCents: 50_030_000,
    totalFeesCents: 2_337,
    feesDragBp: 0,
    feesDragAnnualizedBp: null,
    turnoverAnnualizedBp: null,
    fillCount: 1,
    buyAmountCents: 8_987_000,
    sellAmountCents: 0,
  }
  return {
    experimentId: 'exp-1',
    asOf: '2026-12-03',
    sample: {
      validDays: 9,
      triggeredCards: 1,
      lastCardTradeDate: '2026-12-02',
      lastCardMature60: false,
      sufficientForDescriptive: false,
      sufficientForSignificance: false,
      rules: '少于 120 个有效交易日，只报计数，不下有效性结论。',
    },
    accounts: {
      user: baseUser,
      shadow: { ...baseUser, kind: 'shadow', returnBp: 0, fillCount: 0, buyAmountCents: 0, totalFeesCents: 0, endEquityCents: 50_000_000 },
    },
    benchmark: {
      code: '000001.SH',
      basis: 'price_index',
      startDate: '2026-11-23',
      endDate: '2026-12-03',
      startCloseCents: 353_895,
      endCloseCents: 366_402,
      returnBp: 353,
    },
    excessBp: { user: -342, shadow: -353 },
    execution: { triggeredCards: 1, confirmedCards: 1, filledCards: 1, executionRateBp: 10_000, deviations: [] },
    outcomes: [],
    calibration: { status: 'uncalibrated', brier: null, eligible: false, note: '尚无校准记录。' },
    notes: ['少于 120 个有效交易日，只报计数，不下有效性结论。'],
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
      headline: '今天不用动',
      todos: [],
    },
    experiment: {
      id: 'exp-1',
      name: '虚拟投资顾问',
      policyVersion: 'paper-v3',
      riskTier: 'standard',
      benchmarkCode: '000001.SH',
      initialCashCents: 50_000_000,
      status: 'active',
      startedAt: '2026-11-23T00:00:00.000Z',
      plannedEndAt: null,
      endedAt: null,
      pauseReason: null,
      resetCount: 0,
      resetOf: null,
      createdAt: '2026-11-23T00:00:00.000Z',
    },
    sleeve: null,
    latestPolicyVersion: 'paper-v3',
    accounts: [
      user,
      account({
        id: 'acc-shadow',
        kind: 'shadow',
        name: '影子账户',
        cashCents: 50_000_000,
        equityCents: 50_000_000,
        cumulativeReturnBp: 0,
        positions: [],
        nav: {
          ...user.nav!,
          cashCents: 50_000_000,
          marketValueCents: 0,
          totalEquityCents: 50_000_000,
          dailyReturnBp: null,
        },
      }),
    ],
    nav: {
      latest: user.nav,
      series: [
        { tradeDate: '2026-11-23', totalEquityCents: 50_000_000, dailyReturnBp: 0, drawdownBp: 0, benchmarkCloseCents: 353_895 },
        { tradeDate: '2026-12-03', totalEquityCents: 50_052_663, dailyReturnBp: 11, drawdownBp: 0, benchmarkCloseCents: 366_402 },
      ],
      shadowSeries: [
        { tradeDate: '2026-11-23', totalEquityCents: 50_000_000, dailyReturnBp: 0, drawdownBp: 0 },
        { tradeDate: '2026-12-03', totalEquityCents: 50_000_000, dailyReturnBp: 0, drawdownBp: 0 },
      ],
    },
    agent: {
      latestRun: {
        barsDate: '2026-12-03',
        planTradeDate: '2026-12-04',
        runKind: 'close_plan',
        slot: '',
        status: 'skipped',
        marketView: 'riskOff 生效：量能不足，明日只做防守，不加仓。',
        createdAt: '2026-12-03T09:10:00.000Z',
      },
      decisions: [decision()],
    },
    metrics: metricsReport(),
    metricsError: null,
    cards: { latestTradeDate: null, pendingToday: 0, pendingFuture: 0, items: [] },
    orders: { recent: [], openCount: 0, counts: {} },
    fills: { recent: [], todayCount: 0 },
    reconciliation: { user: null, shadow: null, allPass: false },
    reviews: { daily: null, weekly: null },
  }
}

describe('PaperOverview', () => {
  it('记分卡展示结果与基准口径，不再有手动确认入口', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByRole('heading', { name: /¥500,526\.63/ })).toBeInTheDocument()
    const scorecard = screen.getByRole('heading', { name: /¥500,526\.63/ }).closest('article')
    expect(within(scorecard!).getByText(/累计收益/)).toBeInTheDocument()
    expect(within(scorecard!).getByText('+¥526.63')).toHaveClass('ck-up')
    expect(screen.getAllByText('+0.11%').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('相对上证指数')).toBeInTheDocument()
    // 状态条与记分卡都显示相对基准，取首个即可
    expect(screen.getAllByText('-3.42%').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('价格指数 · 不含股息')).toBeInTheDocument()
    expect(screen.getByText('实验以来')).toBeInTheDocument()
    expect(screen.getByText('满 252 个交易日才计算')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '夏普比率说明' })).toBeInTheDocument()
    expect(screen.getByText('费用拖累')).toBeInTheDocument()
    expect(screen.getByText('累计 ¥23.37')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /最近决策 · 未下单/ })).toHaveAttribute('href', '#paper-agent')

    expect(screen.queryByText(/确认决策卡/)).not.toBeInTheDocument()
    expect(screen.queryByText(/等你决定/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^确认/ })).not.toBeInTheDocument()
  })

  it('记分卡按初始资金算出累计收益金额，亏损带负号', () => {
    const base = summary()
    const lossNav = { ...base.nav.latest!, totalEquityCents: 49_961_428 }
    const lossSummary: PaperSummary = {
      ...base,
      nav: { ...base.nav, latest: lossNav },
      accounts: base.accounts.map((item) => (
        item.kind === 'user' ? { ...item, nav: { ...item.nav!, totalEquityCents: 49_961_428 } } : item
      )),
      metrics: metricsReport({
        accounts: {
          ...base.metrics!.accounts,
          user: { ...base.metrics!.accounts.user, returnBp: -8 },
        },
      }),
    }
    render(<PaperOverview summary={lossSummary} onChanged={vi.fn()} />)

    const amount = screen.getByText('-¥385.72')
    expect(amount).toHaveClass('ck-down')
    expect(amount.closest('article')).toHaveTextContent('累计收益 -¥385.72')
  })

  it('今日计划说明全天由投资顾问自主执行，不需要用户操作', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByRole('heading', { name: '今日计划' })).toBeInTheDocument()
    expect(screen.getByText('今天不用动')).toBeInTheDocument()
    expect(screen.getByText(/全部操作由投资顾问自主执行/)).toBeInTheDocument()
    expect(screen.getByText(/盘前复核截止 09:15/)).toBeInTheDocument()
  })

  it('净值走势带坐标轴刻度、区间筛选与表格视图', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByRole('group', { name: /净值走势/ })).toBeInTheDocument()
    expect(screen.getAllByText('投资顾问净值').length).toBeGreaterThanOrEqual(1)
    // 基准标签跟随 metrics 的基准代码（000001.SH → 上证指数）
    expect(screen.getAllByText('上证指数折算').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('11/23').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('12/03').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText(/^¥\d+\.\d{2}万$/).length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('区间起点').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByRole('button', { name: /逐日净值/ })).not.toBeInTheDocument()

    const all = screen.getByRole('button', { name: '全部' })
    const near = screen.getByRole('button', { name: '近20个交易日' })
    expect(all).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(near)
    expect(near).toHaveAttribute('aria-pressed', 'true')

    // 逐日明细保留在读屏可读的表格里，悬浮卡只是视觉补充
    const table = screen.getByRole('table', { name: '净值走势逐日明细' })
    expect(within(table).getByText('2026-12-03')).toBeInTheDocument()
    expect(within(table).getByText('¥500,526.63')).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: '上证指数折算' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: '规则基线' })).toBeInTheDocument()
  })

  it('顶部状态条声明虚拟资金，并提供暂停入口', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByText('虚拟资金 · 不构成投资建议')).toBeInTheDocument()
    expect(screen.getByText('运行中')).toBeInTheDocument()
    expect(screen.getByText(/较上证指数/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '暂停' })).toBeInTheDocument()
  })

  it('暂停后状态条提供恢复入口', () => {
    const data = summary()
    data.experiment = { ...data.experiment!, status: 'paused', pauseReason: '数据源缺失' }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    // 状态条与记分卡各有一个状态标签；恢复入口只留横幅这一处，避免两份按钮各自触发
    expect(screen.getAllByText('已暂停').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByRole('button', { name: /恢复/ })).toHaveLength(1)
    expect(screen.getByRole('button', { name: '恢复实验' })).toBeInTheDocument()
  })

  it('当前持仓位于净值走势上方', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    const positions = screen.getByRole('heading', { name: '当前持仓' })
    const navHeading = screen.getByRole('heading', { name: '净值走势' })
    expect(positions.compareDocumentPosition(navHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('决策与执行展示市场观点、决策理由与成交明细', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByText(/riskOff 生效/)).toBeInTheDocument()
    expect(screen.getByText('买入')).toBeInTheDocument()
    expect(screen.getByText('已成交')).toBeInTheDocument()
    expect(screen.getByText('置信 72')).toBeInTheDocument()
    expect(screen.getByText(/唯一同时站上 MA20 与 MA60/)).toBeInTheDocument()
    expect(screen.getByText(/成交 1,100 股 × ¥81.70/)).toBeInTheDocument()
    expect(screen.getByText(/成交额 ¥89,870.00/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /完整战绩/ })).toHaveAttribute('href', '/paper/agent')
    // 分割线两端内缩（与 /paper/agent 的决策列表同一套规则）
    const section = screen.getByRole('heading', { name: '投资顾问的决策与执行' }).closest('section')
    expect(section?.querySelector('ul.ck-agent-rows')).not.toBeNull()
  })

  it('决策依据在页内展开：证据、反证、复核条件、计划与最多亏损', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByText('证据')).toBeInTheDocument()
    expect(screen.getByText('收盘站上 MA20 与 MA60')).toBeInTheDocument()
    expect(screen.getByText('成交量低于 20 日均量')).toBeInTheDocument()
    expect(screen.getByText(/收盘跌破 MA20/)).toBeInTheDocument()
    expect(screen.getByText(/计划价 ¥82\.00/)).toBeInTheDocument()
    expect(screen.getByText(/止损 ¥80\.00/)).toBeInTheDocument()
    // (82.00 - 80.00) × 1,100 股 = ¥2,200.00
    expect(screen.getByText('¥2,200.00')).toBeInTheDocument()
    expect(screen.getByText('已执行，成交明细见上方。')).toBeInTheDocument()
    // 页内展开，不出现独立路由入口
    expect(screen.queryByRole('link', { name: /决策详情/ })).not.toBeInTheDocument()
  })

  it('委托已下达但尚未结算的决策显示已委托，不冒充成交', () => {
    const data = summary()
    data.agent.decisions = [decision({ fill: null })]
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText('已委托')).toBeInTheDocument()
    expect(screen.queryByText('已成交')).toBeNull()
  })

  it('说明开盘前下单、16:20 按官方开盘价结算', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByText(/开盘前自动下单，16:20 按官方开盘价结算/)).toBeInTheDocument()
    expect(screen.queryByText(/开盘前自动成交/)).toBeNull()
  })

  it('持仓明细包含成本价、最新价与浮动盈亏', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByRole('heading', { name: '当前持仓' })).toBeInTheDocument()
    expect(screen.getByText(/现金 ¥410,106\.63/)).toBeInTheDocument()
    expect(screen.getByText('¥81.72')).toBeInTheDocument()
    expect(screen.getByText('¥82.20')).toBeInTheDocument()
    expect(screen.getByText('¥528.00')).toBeInTheDocument()
    expect(screen.getByText(/浮动盈亏 \+¥528\.00（\+0\.59%）/)).toBeInTheDocument()
    expect(screen.getByText('18.1%')).toBeInTheDocument()
    expect(screen.getByText(/市值按最近收盘价估值/)).toBeInTheDocument()
  })

  it('多只持仓汇总浮动盈亏，缺价持仓不计入分母', () => {
    const data = summary()
    const user = data.accounts[0]
    data.accounts = [
      account({
        positions: [
          {
            ...user.positions[0],
            remainingCostCents: 1_000_000,
            marketValueCents: 950_000,
            unrealizedCents: -50_000,
            unrealizedPct: -5,
          },
          {
            ...user.positions[0],
            symbolCode: '000001.SZ',
            priceCents: null,
            marketValueCents: null,
            unrealizedCents: null,
            unrealizedPct: null,
            weightPct: null,
          },
        ],
      }),
      data.accounts[1],
    ]
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText(/浮动盈亏 -¥500\.00（-5\.00%）/)).toBeInTheDocument()
  })

  it('全部持仓缺价时浮动盈亏显示占位符', () => {
    const data = summary()
    const user = data.accounts[0]
    data.accounts = [
      account({
        positions: [
          {
            ...user.positions[0],
            priceCents: null,
            marketValueCents: null,
            unrealizedCents: null,
            unrealizedPct: null,
            weightPct: null,
          },
        ],
      }),
      data.accounts[1],
    ]
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText(/浮动盈亏 —/)).toBeInTheDocument()
  })

  it('核心-卫星：展示卫星仓位、上限与核心现金', () => {
    const data = summary()
    data.sleeve = {
      satelliteCapBp: 3_000,
      singleStockCapBp: 600,
      industryCapBp: 1_200,
      satelliteUsedBp: 1_806,
      satelliteCapCents: 15_015_799,
      satelliteUsedCents: 9_042_000,
      coreCashCents: 41_010_663,
      overBp: 0,
    }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText(/卫星 18\.1% \/ 30% · 核心现金 ¥410,106\.63/)).toBeInTheDocument()
    expect(screen.getByText(/浮动盈亏 \+¥528\.00（\+0\.59%）/)).toBeInTheDocument()
    expect(screen.getByText(/全部持股合计为卫星仓（上限 30%）/)).toBeInTheDocument()
    expect(screen.queryByText('卫星超限')).not.toBeInTheDocument()
  })

  it('卫星超限时标注，但持仓与净值照常展示', () => {
    const data = summary()
    data.sleeve = {
      satelliteCapBp: 3_000,
      singleStockCapBp: 600,
      industryCapBp: 1_200,
      satelliteUsedBp: 3_240,
      satelliteCapCents: 15_015_799,
      satelliteUsedCents: 16_217_000,
      coreCashCents: 33_835_663,
      overBp: 240,
    }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText('卫星超限')).toBeInTheDocument()
    expect(screen.getByText(/卫星 32\.4% \/ 30%/)).toBeInTheDocument()
  })

  it('盘中口径：仓位分母改用现金加实时市值，并说明估值来源', () => {
    const data = summary()
    data.accounts = [
      account({
        nav: {
          ...account().nav!,
          // 收盘 nav 与实时权益不同，用来确认分母换成了实时权益（否则得 17.7%）
          totalEquityCents: 51_000_000,
        },
      }),
      data.accounts[1],
    ]
    render(<PaperOverview summary={data} onChanged={vi.fn()} livePricing />)

    expect(screen.getByText(/现金 ¥410,106\.63 · 持仓市值 ¥90,420\.00 · 仓位 18\.1%/)).toBeInTheDocument()
    expect(screen.getByText(/市值按最新价估值（盘中优先实时快照）/)).toBeInTheDocument()
    expect(screen.queryByText(/市值按最近收盘价估值/)).not.toBeInTheDocument()
  })

  it('对照区说明规则基线的空仓原因', () => {
    render(<PaperOverview summary={summary()} onChanged={vi.fn()} />)

    expect(screen.getByRole('heading', { name: '对照 · 规则基线' })).toBeInTheDocument()
    expect(screen.getByText('规则基线累计')).toBeInTheDocument()
    expect(screen.getByText('0 笔成交')).toBeInTheDocument()
    expect(screen.getByText(/规则引擎没有给出候选卡，不是执行故障/)).toBeInTheDocument()
  })

  it('实验台账默认折叠，展开后才有委托、成交与风险内容', () => {
    const data = summary()
    data.fills = { recent: [fill()], todayCount: 1 }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.queryByText('风险状态')).not.toBeInTheDocument()
    expect(screen.queryByText('成交价 ¥81.70')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /实验台账/ }))

    expect(screen.getByText('风险状态')).toBeInTheDocument()
    expect(screen.getByText('委托')).toBeInTheDocument()
    expect(screen.getByText('成交价 ¥81.70')).toBeInTheDocument()
    expect(screen.getByText('成交额 ¥89,870.00')).toBeInTheDocument()
    expect(screen.getByText('费用 ¥23.37')).toBeInTheDocument()
    expect(screen.getByText('含费成本 ¥81.72/股')).toBeInTheDocument()
  })

  it('盘中成交标注「盘中快照」，最近运行按盘中检查点展示', () => {
    const data = summary()
    data.fills = { recent: [fill({ priceBasis: 'intraday_quote' })], todayCount: 1 }
    data.agent = {
      ...data.agent,
      latestRun: {
        barsDate: '2026-12-03',
        planTradeDate: '2026-12-04',
        runKind: 'intraday',
        slot: '10:00',
        status: 'executed',
        marketView: null,
        createdAt: '2026-12-04T02:00:00.000Z',
      },
    }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /实验台账/ }))
    expect(screen.getByText('盘中快照')).toBeInTheDocument()
    expect(screen.getByText(/12\/04 10:00 盘中交易/)).toBeInTheDocument()
  })

  it('暂停时给出恢复入口与暂停原因', () => {
    const data = summary()
    data.experiment = { ...data.experiment!, status: 'paused', pauseReason: '数据复核中' }
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText(/数据复核中/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /恢复实验/ })).toBeInTheDocument()
  })

  it('风控停牌时给出提示，且不存在确认按钮', () => {
    const data = summary()
    data.accounts = [
      account({ risk: { ...account().risk, killSwitch: true, killReason: '测试停牌' } }),
      data.accounts[1],
    ]
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText(/投资顾问账户风控停牌：测试停牌/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /确认/ })).not.toBeInTheDocument()
  })

  it('数据质量失败时风险标签不再显示正常', () => {
    const data = summary()
    data.accounts = [account({ risk: { ...account().risk, dataQuality: 'fail' } })]
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /实验台账/ }))
    expect(screen.getAllByText('数据失败').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText('正常')).not.toBeInTheDocument()
  })

  it('台账折叠摘要能提示对账异常', () => {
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
  })

  it('指标不可用时给出错误提示', () => {
    const data = summary()
    data.metrics = null
    data.metricsError = '计算超时'
    render(<PaperOverview summary={data} onChanged={vi.fn()} />)

    expect(screen.getByText('指标暂不可用：计算超时')).toBeInTheDocument()
  })
})
