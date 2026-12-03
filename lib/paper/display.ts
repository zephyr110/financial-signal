import { formatShortDate } from '@/lib/cockpit/format'

/** 主账户风控是否已阻断新决策；影子账户只影响它自己的自动执行。 */
export function riskBlocking(risk: { killSwitch: boolean; dataQuality: string }): boolean {
  return risk.killSwitch || risk.dataQuality === 'fail'
}

export function clockMinutesToTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/** 未来卡提示用真实日期：周五看到的是下周一，不能写死“明日”。 */
export function futureCardWhen(today: string, tradeDate: string | null): string {
  if (!tradeDate) return '下一交易日'
  const todayMs = Date.parse(`${today}T00:00:00Z`)
  const cardMs = Date.parse(`${tradeDate}T00:00:00Z`)
  const diff = Number.isFinite(todayMs) && Number.isFinite(cardMs)
    ? Math.round((cardMs - todayMs) / 86_400_000)
    : Number.NaN
  return diff === 1 ? '明日' : `下一交易日（${formatShortDate(tradeDate)}）`
}
