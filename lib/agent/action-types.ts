/** 安全动作类型清单：类型联合、运行时白名单与 agent_action 的 CHECK 共用这一份。 */
export const AGENT_ACTION_TYPES = [
  'watch_event',
  'create_task',
  'pin_project',
  'save_memory',
  'watchlist_add',
  'watchlist_remove',
  'watchlist_note',
  'thesis_update',
  'journal_update',
  'research_watch_add',
  'research_watch_remove',
  'research_play_add',
] as const

export type AgentActionType = (typeof AGENT_ACTION_TYPES)[number]
