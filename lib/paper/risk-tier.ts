/**
 * 风险档位常量：客户端组件也要引用，不能放在依赖 node:crypto 的 policy.ts 里。
 */
export type PaperRiskTier = 'standard' | 'conservative'

export const PAPER_RISK_TIERS: readonly PaperRiskTier[] = ['standard', 'conservative']

export function isPaperRiskTier(value: unknown): value is PaperRiskTier {
  return value === 'standard' || value === 'conservative'
}
