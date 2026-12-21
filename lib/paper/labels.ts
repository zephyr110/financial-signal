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

export function reasonLabel(reason: string): string {
  return {
    not_confirmed: '未确认',
    off_plan: '计划外操作',
    risk_blocked: '风控拦截',
    data_blocked: '数据不足',
    SLEEVE_FULL: '卫星仓额度不足',
  }[reason] ?? reason
}
