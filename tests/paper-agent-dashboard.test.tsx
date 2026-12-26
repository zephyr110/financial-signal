import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentAccuracyBucket,
  AgentDashboard,
  AgentDecisionView,
  AgentHorizonAccuracy,
  AgentRunDetail,
} from '@/lib/paper/agent-stats'
import { AgentDashboardView } from '@/components/paper/agent-dashboard'

vi.mock('next/router', () => ({
  useRouter: () => ({
    asPath: '/paper/agent',
    pathname: '/paper/agent',
    query: {},
    push: vi.fn(),
    replace: vi.fn(),
  }),
}))

const originalFetch = global.fetch
afterEach(() => {
  global.fetch = originalFetch
})

function bucket(overrides: Partial<AgentAccuracyBucket> = {}): AgentAccuracyBucket {
  return {
    key: 'buy',
    label: '买入',
    evaluated: 2,
    directionHitRate: 50,
    alphaHitRate: 50,
    avgReturnBp: 100,
    avgAlphaBp: 50,
    ...overrides,
  }
}

function horizon(horizonDays: 1 | 5 | 20, overrides: Partial<AgentHorizonAccuracy> = {}): AgentHorizonAccuracy {
  return {
    horizonDays,
    outcomes: 4,
    directional: 4,
    directionHitRate: 50,
    alphaEvaluated: 4,
    alphaHitRate: 50,
    invalidationRate: 25,
    avgReturnBp: 100,
    avgAlphaBp: 50,
    avgMfeBp: 300,
    avgMaeBp: -200,
    executed: { outcomes: 1, directionHitRate: 100, alphaHitRate: 100, avgReturnBp: 1_000, avgAlphaBp: 800 },
    byAction: [bucket()],
    byConviction: [bucket({ key: '70-84', label: '70-84' })],
    ...overrides,
  }
}

const decision: AgentDecisionView = {
  id: 'adec-arun-1-1',
  runId: 'arun-1',
  decidedForDate: '2026-11-25',
  symbolCode: '600000.SH',
  symbolName: '浦发银行',
  action: 'buy',
  actionLabel: '买入',
  conviction: 78,
  thesis: '站上 20 日均线且量能回升',
  evidence: ['收盘价高于 20 日均线', '量比 1.4'],
  counterEvidence: ['板块资金净流出'],
  invalidation: '收盘跌破 11.00',
  plannedQty: 8_300,
  plannedPriceCents: 1_200,
  stopPriceCents: 1_100,
  status: 'executed',
  statusReason: null,
  positionQtyBefore: 0,
  cardStatus: 'executed',
  orderStatus: 'filled',
  outcomes: [
    {
      horizonDays: 1,
      entryDate: '2026-11-25',
      evaluateDate: '2026-11-26',
      entryPriceCents: 1_000,
      endPriceCents: 1_100,
      returnBp: 1_000,
      benchmarkReturnBp: 200,
      alphaBp: 800,
      maxFavorableBp: 1_200,
      maxAdverseBp: -400,
      directionHit: true,
      alphaHit: true,
      invalidationHit: false,
      dataQuality: 'pass',
    },
  ],
}

function dashboard(overrides: Partial<AgentDashboard> = {}): AgentDashboard {
  return {
    generatedAt: '2026-11-25T09:35:00.000Z',
    experiment: {
      id: 'exp-1',
      name: '五十万实验',
      status: 'active',
      benchmarkCode: 'H00300',
      initialCashCents: 50_000_000,
      startedAt: '2026-06-01T00:00:00.000Z',
    },
    nav: {
      totalEquityCents: 52_000_000,
      cashCents: 20_000_000,
      marketValueCents: 32_000_000,
      positionCount: 2,
      returnBp: 400,
      benchmarkReturnBp: 100,
    },
    counts: { runs: 1, failedRuns: 0, decisions: 1, executed: 1, evaluated: 1 },
    runs: [{
      id: 'arun-1',
      barsDate: '2026-11-24',
      planTradeDate: '2026-11-25',
      status: 'planned',
      triggerSource: 'scheduled',
      runKind: 'close_plan',
      slot: '',
      model: 'deepseek-chat',
      marketView: '震荡偏强，量能温和放大',
      review: '上一期判断基本兑现',
      errorCode: null,
      errorMessage: null,
      decisions: 1,
      executed: 1,
      createdAt: '2026-11-24T09:35:00.000Z',
      completedAt: '2026-11-24T09:36:00.000Z',
    }],
    stats: [
      horizon(1, { directionHitRate: 40, alphaHitRate: 60, avgAlphaBp: 120 }),
      horizon(5, { directionHitRate: 62.5, alphaHitRate: 50, avgAlphaBp: 70 }),
      horizon(20, { outcomes: 0, directional: 0, directionHitRate: null, alphaEvaluated: 0, alphaHitRate: null }),
    ],
    recentDecisions: [decision],
    curve: [
      { date: '2026-11-21', totalEquityCents: 50_000_000, dailyReturnBp: 0, drawdownBp: 0 },
      { date: '2026-11-24', totalEquityCents: 52_000_000, dailyReturnBp: 400, drawdownBp: 0 },
    ],
    ...overrides,
  }
}

const detail: AgentRunDetail = {
  run: {
    id: 'arun-1',
    experimentId: 'exp-1',
    barsDate: '2026-11-24',
    planTradeDate: '2026-11-25',
    triggerSource: 'scheduled',
    runKind: 'close_plan',
    slot: '',
    status: 'planned',
    model: 'deepseek-chat',
    promptVersion: 'paper-agent-v1',
    inputJson: '{"market":{"gateRiskOff":false}}',
    rawResponse: '{"marketView":"震荡偏强"}',
    marketView: '震荡偏强，量能温和放大',
    review: '上一期判断基本兑现',
    usageJson: '{"total_tokens":100}',
    errorCode: null,
    errorMessage: null,
    createdAt: '2026-11-24T09:35:00.000Z',
    completedAt: '2026-11-24T09:36:00.000Z',
  },
  attempts: [{ attemptNo: 1, rawResponse: '{}', errorMessage: null, usageJson: '{}', createdAt: '2026-11-24T09:35:30.000Z' }],
  decisions: [decision],
  events: [{ id: 1, decisionId: null, kind: 'planned', message: '计划已落库', payload: '{}', createdAt: '2026-11-24T09:36:00.000Z' }],
  cards: [],
  orders: [],
}

describe('AgentDashboardView', () => {
  it('默认看 T+5，可切到 T+1；战绩数字直接来自 horizons', () => {
    render(<AgentDashboardView dashboard={dashboard()} />)

    const t1 = screen.getByRole('button', { name: 'T+1' })
    const t5 = screen.getByRole('button', { name: 'T+5' })
    expect(screen.getByRole('button', { name: 'T+20' })).toBeInTheDocument()
    expect(t5).toHaveAttribute('aria-pressed', 'true')
    expect(t1).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('62.5%')).toBeInTheDocument()

    fireEvent.click(t1)
    expect(t1).toHaveAttribute('aria-pressed', 'true')
    expect(t5).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('40.0%')).toBeInTheDocument()
    expect(screen.getByText('震荡偏强，量能温和放大')).toBeInTheDocument()
  })

  it('主账户摘要同时给出累计收益金额与百分比', () => {
    render(<AgentDashboardView dashboard={dashboard()} />)

    expect(screen.getByText(/主账户总资产 ¥52\.00万/)).toBeInTheDocument()
    const amount = screen.getByText('+¥2.00万')
    expect(amount).toHaveClass('ck-up')
    expect(amount.parentElement).toHaveTextContent('累计收益 +¥2.00万（+4.00%）')
  })

  it('累计收益为负时带负号并标记下跌色', () => {
    render(<AgentDashboardView dashboard={dashboard({
      nav: {
        totalEquityCents: 49_000_000,
        cashCents: 20_000_000,
        marketValueCents: 29_000_000,
        positionCount: 1,
        returnBp: -200,
        benchmarkReturnBp: 100,
      },
    })} />)

    const amount = screen.getByText('-¥1.00万')
    expect(amount).toHaveClass('ck-down')
    expect(amount.parentElement).toHaveTextContent('累计收益 -¥1.00万（-2.00%）')
  })

  it('列出决策的证据、反证、证伪条件与 T+1 结果', () => {
    render(<AgentDashboardView dashboard={dashboard()} />)
    fireEvent.click(screen.getByRole('button', { name: '按决策' }))

    expect(screen.getByText('浦发银行')).toBeInTheDocument()
    expect(screen.getByText('站上 20 日均线且量能回升')).toBeInTheDocument()
    const disclosure = screen.getByRole('heading', { name: '证据与证伪', level: 3 }).closest('.ck-disclosure')
    expect(disclosure).toHaveClass('ck-disclosure--compact', 'mt-3')
    expect(screen.getByText('收盘价高于 20 日均线')).toBeInTheDocument()
    expect(screen.getByText('板块资金净流出')).toBeInTheDocument()
    expect(screen.getByText(/收盘跌破 11\.00/)).toBeInTheDocument()
    expect(screen.getByText('+10.00%')).toBeInTheDocument()
    expect(screen.getByText('α +8.00%')).toBeInTheDocument()
    expect(screen.getByText('已成交')).toBeInTheDocument()
  })

  it('计划与决策合并成一组视图，按日可按下单与失败筛选', () => {
    render(<AgentDashboardView dashboard={dashboard()} />)

    expect(screen.getByRole('button', { name: '按日' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /11\/24 收盘/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '失败' }))
    expect(screen.getByText('最近 30 次里没有失败的计划')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '全部' }))
    expect(screen.getByRole('button', { name: /11\/24 收盘/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '按决策' }))
    expect(screen.queryByRole('button', { name: /11\/24 收盘/ })).not.toBeInTheDocument()
    expect(screen.getByText('浦发银行')).toBeInTheDocument()
  })

  it('点开运行记录会拉取完整审计，展开后看输入与事件', async () => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: detail }),
    }) as unknown as Response)

    render(<AgentDashboardView dashboard={dashboard()} />)
    fireEvent.click(screen.getByRole('button', { name: /11\/24 收盘/ }))

    expect(global.fetch).toHaveBeenCalledWith('/api/paper/agent/runs/arun-1', expect.anything())
    expect(await screen.findByRole('heading', { name: '11/24 收盘 → 计划 11/25' })).toBeInTheDocument()
    // 内部运行 ID 与提示词版本只留给审计数据，不进界面
    expect(screen.queryByText(/arun-1/)).not.toBeInTheDocument()
    expect(screen.queryByText(/paper-agent-v1/)).not.toBeInTheDocument()

    const logTrigger = screen.getByRole('button', { name: '运行日志' })
    expect(logTrigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(logTrigger)
    expect(logTrigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('计划已落库')).toBeVisible()

    const rawTrigger = screen.getByRole('button', { name: '原始数据' })
    expect(rawTrigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(rawTrigger)
    expect(screen.getByText('原始输入（行情/新闻/账户快照）')).toBeVisible()
    expect(screen.getByText('{"market":{"gateRiskOff":false}}')).toBeVisible()
  })

  it('失败计划用中文原因展示，不露出错误码、原始报错与内部标识', async () => {
    const failedRun = {
      ...dashboard().runs[0],
      id: 'arun-exp-fef539b6-2026-12-21',
      barsDate: '2026-12-21',
      planTradeDate: '2026-12-22',
      status: 'failed' as const,
      marketView: null,
      review: null,
      decisions: 0,
      executed: 0,
      errorCode: 'LLM_INVALID_OUTPUT',
      errorMessage: 'Unexpected end of JSON input',
    }
    const failedDetail: AgentRunDetail = {
      run: {
        ...detail.run,
        id: failedRun.id,
        barsDate: '2026-12-21',
        planTradeDate: '2026-12-22',
        status: 'failed',
        promptVersion: 'paper-agent-v6',
        marketView: null,
        review: null,
        rawResponse: '{"marketView":',
        errorCode: 'LLM_INVALID_OUTPUT',
        errorMessage: 'Unexpected end of JSON input',
      },
      attempts: [
        {
          attemptNo: 1,
          rawResponse: '{"marketView":',
          errorMessage: 'Unexpected end of JSON input',
          usageJson: '{}',
          createdAt: '2026-12-21T09:35:30.000Z',
        },
        {
          attemptNo: 2,
          rawResponse: '{"marketView":',
          errorMessage: "Expected ',' or ']' after array element in JSON at position 830",
          usageJson: '{}',
          createdAt: '2026-12-21T09:36:30.000Z',
        },
      ],
      decisions: [],
      events: [
        {
          id: 1,
          decisionId: null,
          kind: 'attempt_failed',
          message: "Expected ',' or ']' after array element in JSON at position 830",
          payload: '{}',
          createdAt: '2026-12-21T09:36:30.000Z',
        },
        {
          id: 2,
          decisionId: null,
          kind: 'failed',
          message: '模型输出未通过校验',
          payload: '{}',
          createdAt: '2026-12-21T09:36:30.000Z',
        },
      ],
      cards: [],
      orders: [],
    }
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: failedDetail }),
    }) as unknown as Response)

    render(<AgentDashboardView dashboard={dashboard({
      runs: [failedRun],
      counts: { runs: 1, failedRuns: 1, decisions: 0, executed: 0, evaluated: 0 },
    })} />)

    expect(screen.getByText('模型输出不完整，本次未生成计划')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /12\/21 收盘/ }))
    expect(await screen.findByRole('heading', { name: '12/21 收盘 → 计划 12/22' })).toBeInTheDocument()
    // 列表行与详情横幅各一次，都是同一句可读原因
    expect(screen.getAllByText('模型输出不完整，本次未生成计划')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: '运行日志' }))
    expect(screen.getAllByText(/失败：模型输出不完整/)).toHaveLength(2)
    expect(screen.getByText(/模型输出未通过校验/)).toBeVisible()

    for (const raw of [/LLM_INVALID_OUTPUT/, /Unexpected end of JSON input/, /position 830/, /arun-exp-/, /paper-agent-v/]) {
      expect(screen.queryByText(raw)).not.toBeInTheDocument()
    }
  })

  it('运行状态区常驻，触发失败改用 alert 且不显示已入队', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      json: async () => ({ error: { message: '队列已满，稍后再试' } }),
    }) as unknown as Response)

    render(<AgentDashboardView dashboard={dashboard()} />)

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '立即生成计划' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('队列已满，稍后再试')
    expect(status).toHaveTextContent('')
  })

  it('盘中交易记录按检查点展示，和收盘计划区分', async () => {
    const intradayRun = {
      ...dashboard().runs[0],
      id: 'arun-exp-1-2026-11-24-intraday-1000',
      runKind: 'intraday',
      slot: '10:00',
      marketView: null,
      review: null,
    }
    const intradayDetail: AgentRunDetail = {
      ...detail,
      run: {
        ...detail.run,
        id: intradayRun.id,
        runKind: 'intraday',
        slot: '10:00',
        promptVersion: 'paper-agent-intraday-v1',
      },
    }
    global.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: intradayDetail }),
    }) as unknown as Response)

    render(<AgentDashboardView dashboard={dashboard({ runs: [intradayRun] })} />)
    const row = screen.getByRole('button', { name: /11\/25 10:00 盘中/ })
    expect(row).toHaveTextContent('即时成交')
    fireEvent.click(row)
    expect(await screen.findByRole('heading', { name: '11/25 10:00 盘中交易' })).toBeInTheDocument()
    expect(screen.queryByText(/paper-agent-intraday-v1/)).not.toBeInTheDocument()
  })

  it('没有计划记录时不渲染筛选组', () => {
    render(<AgentDashboardView dashboard={dashboard({
      runs: [],
      counts: { runs: 0, failedRuns: 0, decisions: 0, executed: 0, evaluated: 0 },
    })} />)

    expect(screen.queryByRole('group', { name: '筛选计划' })).not.toBeInTheDocument()
    expect(screen.getByText('还没有计划记录')).toBeInTheDocument()
  })

  it('没有实验时给出创建入口，而不是空表格', () => {
    render(<AgentDashboardView dashboard={dashboard({
      experiment: null,
      nav: null,
      counts: { runs: 0, failedRuns: 0, decisions: 0, executed: 0, evaluated: 0 },
      runs: [],
      recentDecisions: [],
      curve: [],
    })} />)

    expect(screen.getByText('模拟盘还没建实验')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '去创建' })).toHaveAttribute('href', '/paper')
  })
})
