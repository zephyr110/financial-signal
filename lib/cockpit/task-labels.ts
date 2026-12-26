// 任务展示名（客户端安全：tasks.ts 依赖 node/DB，组件不能直接从那里拿常量）。

export const TASK_LABEL: Record<string, string> = {
  news_pipeline: '新闻管线',
  market_snapshot: '板块行情快照',
  daily_brief: '收盘简报',
  thesis_review: '论点复核',
  ask: '简报问答',
  weekly_review: '周度复盘',
  symbol_deep_dive: '个股深挖',
  market_ingest: '行情入库',
  market_backfill: '个股补行情',
  akshare_ingest: 'T2 补充入库',
  daily_close: '每日收盘流程',
  desk_tick: '投研台刷新',
  desk_investigation: '预警深挖',
  paper_preopen_check: '模拟盘盘前复核',
  paper_cutoff: '模拟盘截止冻结',
  paper_settle: '模拟盘结算',
  paper_position_scan: '模拟盘持仓扫描',
  paper_reconcile: '模拟盘估值对账',
  paper_review_daily: '模拟盘当日复盘',
  paper_cards_next_day: '模拟盘次日决策卡',
  paper_review_weekly: '模拟盘周复盘',
  paper_evaluate_outcomes: '模拟盘决策评估',
  paper_agent_plan: '投资顾问 agent 制定计划',
  paper_agent_outcomes: '投资顾问 agent 决策评估',
  paper_intraday: '投资顾问盘中交易',
  thesis_audit: '论点巡检',
  research_watch_scan: '研究值守扫描',
  db_backup: '数据库备份',
  db_restore_drill: '数据库恢复演练',
}

export const TASK_LANE_LABELS: Record<string, string> = {
  core: '核心',
  interactive: '交互',
  background: '后台',
}

export const TASK_EVENT_TYPE_LABELS: Record<string, string> = {
  queued: '入队',
  started: '开始执行',
  retry: '重试',
  succeeded: '成功',
  failed: '失败',
  canceled: '已取消',
}
