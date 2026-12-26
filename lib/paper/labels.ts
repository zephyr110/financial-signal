import type { PaperSummaryAction } from './summary'

/** 模拟盘中文标签与数值口径（组件与服务端文案共用）。 */

export const EXPERIMENT_STATUS: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  planned: '未开始',
  closed: '已关闭',
}

export const ACTION_LABEL: Record<PaperSummaryAction, string> = {
  setup: '先建实验',
  start: '开始实验',
  resume: '恢复实验',
  wait_settlement: '等待结算',
  hold: '保持观察',
  blocked: '暂停操作',
}

export const CARD_STATUS: Record<string, string> = {
  active: '待确认',
  triggered: '已触发',
  confirmed: '已确认',
  executed: '已成交',
  not_triggered: '未触发',
  invalidated: '已失效',
  expired: '已过期',
  dismissed: '已忽略',
}

export const STANCE_LABEL: Record<string, string> = {
  candidate: '候选买入',
  observe: '观察',
  caution: '谨慎',
  avoid: '回避',
}

export const ORDER_STATUS: Record<string, string> = {
  confirmed: '已确认',
  settlement_pending: '待结算',
  filled: '已成交',
  rejected: '已拒绝',
  expired: '已过期',
  trigger_not_met: '未触发',
  canceled: '已撤销',
}

export const AGENT_ACTION: Record<string, string> = {
  buy: '买入',
  add: '加仓',
  reduce: '减仓',
  exit: '清仓',
  hold: '持有',
  avoid: '回避',
}

export const AGENT_DECISION_STATUS: Record<string, string> = {
  executed: '已委托',
  noted: '仅记录',
  skipped: '未成交',
  pending: '待下单',
  planned: '待下单',
  rejected: '被拒绝',
}

export const AGENT_RUN_STATUS: Record<string, string> = {
  executed: '已下单',
  skipped: '未下单',
  noted: '仅记录',
  failed: '失败',
  planning: '生成中',
  planned: '已计划',
  partial: '部分下单',
}

/** 模拟盘 Agent 运行日志的事件类型（lib/paper/agent.ts insertAgentEvent）。 */
export const AGENT_EVENT_KIND: Record<string, string> = {
  decision: '决策',
  planning: '规划中',
  planned: '计划完成',
  retry: '重试',
  failed: '失败',
  attempt_failed: '尝试失败',
  order_found: '匹配委托',
  order_confirmed: '委托确认',
  filled: '委托成交',
  skipped: '跳过执行',
  rejected: '委托被拒',
}

/** 投资顾问计划失败原因（paper_agent_runs.error_code / 任务 reason）→ 面向用户的中文短句。 */
export const AGENT_FAILURE_REASON: Record<string, string> = {
  LLM_TIMEOUT: '模型响应超时',
  LLM_UNAVAILABLE: '模型服务暂时不可用',
  LLM_INVALID_OUTPUT: '模型输出不完整',
  LLM_NOT_CONFIGURED: '未配置模型 API Key',
  NO_MARKET_DATA: '当日行情尚未入库',
  PLAN_PERSIST_FAILED: '计划写入失败',
  PARTIAL_PLAN: '已写入部分决策',
  STALE_QUOTE: '盘中快照过期',
  ALREADY_PLANNING: '计划正在生成中',
}

/** 计划失败时给用户看的一句话；错误码与底层报错只留在审计数据里。 */
export function agentFailureLabel(code: string | null | undefined): string {
  const reason = (code && AGENT_FAILURE_REASON[code]) || '其他原因'
  return `${reason}，本次未生成计划`
}

/** 单次模型尝试的原始报错（JSON.parse / 传输层 / 截断）→ 可读原因。 */
export function agentAttemptFailureLabel(message: string | null | undefined): string {
  const text = String(message ?? '')
  if (/截断|长度上限/.test(text)) return '模型输出被截断'
  if (/超时|timeout|aborted/i.test(text)) return '模型响应超时'
  if (/连接失败|LLM API|unavailable|ECONN|ENOTFOUND|fetch failed/i.test(text)) return '模型服务不可用'
  if (/JSON|Unexpected|Expected|Unterminated|position/i.test(text)) return '模型输出不完整'
  return '模型输出未通过校验'
}

/** 决策的 executed 只代表委托已下达；有成交记录才显示为已成交。 */
export function agentDecisionStatusLabel(status: string, filled: boolean): string {
  if (status === 'executed') return filled ? '已成交' : '已委托'
  return AGENT_DECISION_STATUS[status] ?? status
}

export const BENCHMARK_LABEL: Record<string, string> = {
  '000001.SH': '上证指数',
}

export const RISK_LABEL: Record<string, string> = {
  pass: '数据正常',
  warn: '数据警告',
  fail: '数据失败',
}

export const RECON_STATUS: Record<string, string> = {
  pass: '对账通过',
  fail: '对账不平衡',
  missing_price: '缺价挂起',
}

/** 模拟盘风控/风险事件的级别（paper_risk_events.severity）。 */
export const RISK_EVENT_SEVERITY_LABEL: Record<string, string> = {
  info: '提示',
  warn: '警告',
  block: '拦截',
}

export function formatNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString('zh-CN')
}

export function positiveTone(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return 'ck-flat'
  return value > 0 ? 'ck-up' : 'ck-down'
}

/** 决策未成交/账户停牌的原因码 → 中文短句；界面不能直接回显这些内部码。 */
export function reasonLabel(reason: string): string {
  return {
    not_confirmed: '未确认',
    off_plan: '计划外操作',
    risk_blocked: '风控拦截',
    data_blocked: '数据不足',
    SLEEVE_FULL: '卫星仓额度不足',
    DATA_BLOCKED: '数据不足',
    DATA_QUALITY: '数据质量不通过',
    MARKET_RISK_OFF: '市场风险规避，暂不买入',
    CONVICTION_BELOW_POLICY: '置信度低于门槛',
    MISSING_PRICE_OR_ATR: '缺少价格或波动数据',
    NO_SIZE: '仓位不足一手',
    NOT_HELD: '未持有该标的',
    MAX_NEW_POSITIONS: '达到当日新开仓上限',
    MAX_DAILY_ORDERS: '达到当日下单上限',
    SUSPENDED: '停牌',
    NO_CARD: '缺少决策卡，未下单',
    CARD_NOT_ACTIVE: '决策卡未处于生效状态',
    CARD_INVALID: '决策卡参数无效',
    NOT_AVAILABLE_T1: '可卖数量不足（T+1 或已冻结）',
    STALE_QUOTE: '盘中快照过期',
    NO_QUOTE: '缺少盘中快照',
    STOP_HIT: '价格已跌破止损价',
    ACCOUNT_INACTIVE: '账户未激活',
    STALE_TRADE_DATE: '非当日盘中任务',
    SLOT_CLOSED: '已过盘中检查点时段',
    INVALID_SLOT: '无效的盘中检查点',
    EXECUTE_ERROR: '执行异常，已跳过',
    LEDGER_MISMATCH: '账本不一致，账户已停牌核查',
    RISK_DRAWDOWN: '组合回撤触发暂停，禁止新买入',
    RISK_POSITION_CAP: '仓位上限受限',
    RISK_INDUSTRY_CAP: '行业集中度超限',
    RISK_CASH: '现金不足',
    RISK_DAILY_LOSS: '当日亏损达到上限',
    RISK_T1: 'T+1 限制，今天买入的明天才能卖',
    RISK_GAP: '单笔最大亏损超限',
    RISK_REJECTED: '风控未通过',
    LIMIT_UP: '涨停无法买入',
    LIMIT_DOWN: '跌停无法卖出',
    MISSING_PRICE: '缺少价格',
    TRIGGER_NOT_MET: '未到触发价',
    TOO_LATE: '已过交易时段',
    ODD_LOT: '零股需一次卖出',
    INVALID_INPUT: '输入参数无效',
    INVALID_STATE: '账户状态不允许',
    POLICY_MISMATCH: '策略版本不一致',
    IDEMPOTENCY_CONFLICT: '重复提交，已忽略',
    NOT_FOUND: '未找到记录',
    ORDER_CONFIRMED: '委托已确认',
    ORDER_SETTLEMENT_PENDING: '委托待结算',
    ORDER_FILLED: '委托已成交',
    ORDER_REJECTED: '委托被拒',
    ORDER_EXPIRED: '委托已过期',
    ORDER_TRIGGER_NOT_MET: '委托未触发',
    ORDER_CANCELED: '委托已撤销',
  }[reason] ?? reason
}
