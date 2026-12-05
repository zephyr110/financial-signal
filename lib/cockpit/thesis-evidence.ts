/** 论点证据的方向枚举与上限：UI、API 与类型共用一份，避免各处漂移。 */
export const EVIDENCE_DIRECTIONS = ['support', 'oppose', 'neutral'] as const

export type EvidenceDirection = (typeof EVIDENCE_DIRECTIONS)[number]

export const EVIDENCE_DIRECTION_LABELS: Record<EvidenceDirection, string> = {
  support: '支撑',
  oppose: '反方',
  neutral: '中性',
}

export const EVIDENCE_DIRECTION_ITEMS = EVIDENCE_DIRECTIONS.map((value) => ({
  value,
  label: EVIDENCE_DIRECTION_LABELS[value],
}))

export const EVIDENCE_MAX_ITEMS = 12
export const EVIDENCE_SUMMARY_MAX = 200
export const EVIDENCE_SOURCE_ID_MAX = 200
export const EVIDENCE_OBSERVED_AT_MAX = 40
