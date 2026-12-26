import { createClient } from '@libsql/client';
import type { Client, InStatement, Transaction, TransactionMode } from '@libsql/client';
import { industryDisplayName, localizeIndustrySlug } from './constants';
import { AGENT_ACTION_TYPES } from './agent/action-types';
import { cachedRead, readCacheKey, READ_CACHE_TTL, clearReadCache } from './read-cache';
import { ftsMatchQuery, hasFtsTable } from './search/fts';
import crypto from 'crypto';
import { readDbConfig, resolveDbTarget, type DbTarget } from './db-config';

/** paper_nav 只追加：v19 建表与 v29 迁移重建共用，避免两处 DDL 漂移。 */
const PAPER_NAV_NO_UPDATE_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS paper_nav_no_update
  BEFORE UPDATE ON paper_nav
  BEGIN SELECT RAISE(ABORT, 'paper_nav is append-only'); END;`;

/** 模拟盘核心表 DDL：v19/v20 建表与 v30 重建共用，CHECK 约束扩围（盘中委托/快照成交/盘中运行）只改一处。 */
function paperOrdersTableSql(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
        id                  TEXT PRIMARY KEY,
        experiment_id       TEXT NOT NULL REFERENCES paper_experiments(id),
        account_id          TEXT NOT NULL REFERENCES paper_accounts(id),
        card_id             TEXT REFERENCES paper_decision_cards(id),
        card_version        INTEGER,
        actor               TEXT NOT NULL DEFAULT 'user' CHECK (actor IN ('user','shadow')),
        symbol_code         TEXT NOT NULL,
        side                TEXT NOT NULL CHECK (side IN ('buy','sell')),
        order_type          TEXT NOT NULL CHECK (order_type IN ('open_market','open_price_condition','intraday_market')),
        qty                 INTEGER NOT NULL CHECK (qty > 0),
        condition_op        TEXT CHECK (condition_op IN ('lte','gte')),
        trigger_price_cents INTEGER CHECK (trigger_price_cents IS NULL OR trigger_price_cents > 0),
        status              TEXT NOT NULL CHECK (status IN ('confirmed','settlement_pending','filled','rejected','expired','trigger_not_met','canceled')),
        client_request_id   TEXT NOT NULL,
        idempotency_key     TEXT NOT NULL,
        request_hash        TEXT NOT NULL,
        target_trade_date   TEXT NOT NULL,
        off_plan_reason     TEXT,
        reject_code         TEXT,
        reject_detail       TEXT,
        is_demo             INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
        confirmed_at        TEXT,
        cutoff_at           TEXT,
        settled_at          TEXT,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL,
        UNIQUE (account_id, client_request_id),
        UNIQUE (account_id, idempotency_key),
        CHECK (side = 'sell' OR card_id IS NOT NULL OR order_type = 'intraday_market')
      )`;
}

function paperFillsTableSql(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
        id                   TEXT PRIMARY KEY,
        order_id             TEXT NOT NULL UNIQUE REFERENCES paper_orders(id),
        experiment_id        TEXT NOT NULL REFERENCES paper_experiments(id),
        account_id           TEXT NOT NULL REFERENCES paper_accounts(id),
        symbol_code          TEXT NOT NULL,
        side                 TEXT NOT NULL CHECK (side IN ('buy','sell')),
        qty                  INTEGER NOT NULL CHECK (qty > 0),
        price_cents          INTEGER NOT NULL CHECK (price_cents > 0),
        gross_cents          INTEGER NOT NULL CHECK (gross_cents > 0),
        commission_cents     INTEGER NOT NULL DEFAULT 0 CHECK (commission_cents >= 0),
        stamp_tax_cents      INTEGER NOT NULL DEFAULT 0 CHECK (stamp_tax_cents >= 0),
        transfer_fee_cents   INTEGER NOT NULL DEFAULT 0 CHECK (transfer_fee_cents >= 0),
        slippage_cents       INTEGER NOT NULL DEFAULT 0 CHECK (slippage_cents >= 0),
        total_fees_cents     INTEGER NOT NULL DEFAULT 0 CHECK (total_fees_cents >= 0),
        trade_date           TEXT NOT NULL,
        trade_time           TEXT NOT NULL,
        settled_at           TEXT NOT NULL,
        price_basis          TEXT NOT NULL CHECK (price_basis IN ('official_daily_open','manual','intraday_quote')),
        price_source_id      TEXT NOT NULL,
        bar_fetched_at       TEXT,
        bar_hash             TEXT,
        snapshot_id          TEXT,
        quote_trade_time     TEXT,
        quote_source_id      TEXT,
        quote_delay_seconds  INTEGER,
        is_demo              INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
        created_at           TEXT NOT NULL
      )`;
}

function paperAgentRunsTableSql(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
        id                TEXT PRIMARY KEY,
        experiment_id     TEXT NOT NULL REFERENCES paper_experiments(id),
        account_id        TEXT NOT NULL REFERENCES paper_accounts(id),
        bars_date         TEXT NOT NULL,
        plan_trade_date   TEXT NOT NULL,
        trigger_source    TEXT NOT NULL CHECK (trigger_source IN ('scheduled','manual','retry')),
        status            TEXT NOT NULL CHECK (status IN ('planning','planned','partial','executed','failed','skipped')),
        model             TEXT,
        prompt_version    TEXT NOT NULL,
        input_json        TEXT NOT NULL,
        raw_response      TEXT,
        market_view       TEXT,
        review            TEXT,
        decisions_json    TEXT NOT NULL DEFAULT '[]',
        usage_json        TEXT,
        error_code        TEXT,
        error_message     TEXT,
        run_kind          TEXT NOT NULL DEFAULT 'close_plan' CHECK (run_kind IN ('close_plan','intraday')),
        slot              TEXT NOT NULL DEFAULT '',
        created_at        TEXT NOT NULL,
        completed_at      TEXT,
        UNIQUE (experiment_id, bars_date, run_kind, slot)
      )`;
}

/**
 * 默认本地文件 SQLite；Turso 仅在设置里显式选择或 DB_BACKEND=turso 时使用。
 * 环境里遗留的 TURSO_* 不再隐式生效——远程配额耗尽不会把整站拖到不可用。
 * Vercel 无持久磁盘，未显式指定后端时仍要求 Turso。
 */
export { resolveDbTarget };
export type { StoredDbConfig } from './db-config';

let activeDbTarget: DbTarget | null = null;

/** 当前进程实际连着的库；null 表示还没建过连接。 */
export function getActiveDbTarget(): DbTarget | null {
  return activeDbTarget;
}

let warnedIgnoredTurso = false;

function resolveClientConfig() {
  const target = resolveDbTarget(process.env, readDbConfig());
  if (!warnedIgnoredTurso && process.env.NODE_ENV !== 'test'
    && target.url.startsWith('file:') && process.env.TURSO_DATABASE_URL) {
    warnedIgnoredTurso = true;
    console.warn('[db] 检测到 TURSO_DATABASE_URL，但当前使用本地数据库；如需远端库请在设置中选择 Turso 或设置 DB_BACKEND=turso');
  }
  return target;
}

/** 远程 Turso(URL 非 file:)vs 本地文件库——迁移起点/PRAGMA 行为据此分支。 */
function isTursoConfig(): boolean {
  return !resolveClientConfig().url.startsWith('file:');
}

/**
 * 本地 SQLite 同一文件不支持并发写事务；任务的两个 lane 会并行执行，
 * 因此所有 DB 操作按进程串行排队（事务持有到 commit/rollback）。
 * Turso 走 HTTP，事务彼此独立，不需要这把锁。
 */
class DbOperationQueue {
  private tail: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await before;
    return release;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

function createGuardedClient(raw: Client): Client {
  const queue = new DbOperationQueue();
  let closed = false;

  const guarded = {
    execute: ((stmt: InStatement | string, args?: unknown) => {
      if (typeof stmt === 'string') {
        return queue.run(() => raw.execute(stmt, args as Parameters<Client['execute']>[1]));
      }
      return queue.run(() => raw.execute(stmt));
    }) as Client['execute'],
    batch: ((stmts: Parameters<Client['batch']>[0], mode?: Parameters<Client['batch']>[1]) =>
      queue.run(() => raw.batch(stmts, mode))) as Client['batch'],
    executeMultiple: (sql: string) => queue.run(() => raw.executeMultiple(sql)),
    sync: () => queue.run(() => raw.sync()),
    async transaction(mode?: TransactionMode): Promise<Transaction> {
      const release = await queue.acquire();
      let tx: Transaction;
      try {
        tx = await raw.transaction(mode);
      } catch (err) {
        release();
        throw err;
      }
      return {
        execute: (stmt) => tx.execute(stmt),
        batch: (stmts) => tx.batch(stmts),
        executeMultiple: (sql) => tx.executeMultiple(sql),
        commit: async () => {
          try { await tx.commit(); } finally { release(); }
        },
        rollback: async () => {
          try { await tx.rollback(); } finally { release(); }
        },
        close: () => {
          try { tx.close(); } finally { release(); }
        },
        get closed() { return tx.closed; },
      };
    },
    close: () => {
      closed = true;
      raw.close();
    },
    reconnect: () => {
      closed = false;
      raw.reconnect();
    },
    get closed() { return closed; },
  };
  // Client 接口还声明了 migrate/protocol 等本项目不用的成员
  return guarded as unknown as Client;
}

// 保持宽松类型：大量历史调用点把 unknown[] 直接传给 execute，收紧会牵连全库
let client: any;
let schemaReady;
let localPragmas: Promise<void> | undefined;

/** 本地库连接基线：WAL 提升读写并发，busy_timeout 吸收短时锁竞争。
 * 失败不致命（只读/网络盘不支持 WAL 时退回默认模式）。 */
async function applyLocalPragmas(raw: Client): Promise<void> {
  for (const pragma of ['PRAGMA journal_mode = WAL', 'PRAGMA busy_timeout = 5000', 'PRAGMA foreign_keys = ON']) {
    try { await raw.execute(pragma); } catch { /* 保持默认值 */ }
  }
}

export async function getDb() {
  if (!client) {
    const target = resolveClientConfig();
    activeDbTarget = target;
    const raw = createClient(target);
    if (target.url.startsWith('file:')) {
      client = createGuardedClient(raw);
      localPragmas = applyLocalPragmas(raw);
    } else {
      client = raw;
    }
  }
  if (localPragmas) await localPragmas;
  let m = schemaReady;
  if (!m) {
    m = migrate(client);
    schemaReady = m;
  }
  try {
    await m;
  } catch (err) {
    // 迁移失败可重试:瞬时网络错误/并发 ALTER 竞态不应把实例永久毒化
    // (仅当仍是我们观察的同一个 promise 时才重置,避免清掉并发请求刚建的新迁移)
    if (schemaReady === m) schemaReady = undefined;
    throw err;
  }
  return client;
}

// ────────────────────────────────────────────────────────────
// 版本化 schema 迁移（替代 ad-hoc ALTER 猜列）。
// - 版本号记录在 schema_migrations 表（version 主键）：Turso 远程库禁止
//   `PRAGMA user_version = N` 写入（SQL_PARSE_ERROR），表记录跨 Turso/本地通用
// - 起点 = max(PRAGMA 读, 版本表)——本地老库（PRAGMA 仍存 1-3）直接跳到缺失版本；
//   Turso 库 PRAGMA 恒 0，从 v1 依序补跑（各 up 均幂等，老表 IF NOT EXISTS 跳过）
// - 每个迁移的 up() 必须幂等：老库缺列/已存在都能安全重跑（启动中断后从断点续跑）
// - 新库版本 0 → 依序执行全部迁移；老库只跑缺失版本
// ────────────────────────────────────────────────────────────

const MIGRATIONS: Array<{ version: number; name: string; up: (db) => Promise<void> }> = [
  { version: 1, name: '基线表结构(建表+索引)', up: baselineSchema },
  { version: 2, name: 'news_archive.docurl 列', up: migrationAddDocurl },
  { version: 3, name: 'event_threads.dedup_key + 历史去重', up: migrationThreadDedup },
  { version: 4, name: 'app_session.user_id(会话按用户关联+token 存哈希)', up: migrationSessionUserId },
  { version: 5, name: 'backtest_result.direction(方向命中率:多/空/中性/混合)', up: migrationBacktestDirection },
  { version: 6, name: 'event_thread_signal 关联表 + 历史回填', up: migrationEventThreadSignal },
  { version: 7, name: 'event_log.created_at 索引', up: migrationEventLogCreatedIndex },
  { version: 8, name: '个人投研驾驶舱表结构(来源/行情/简报/持仓/任务)', up: migrationCockpitSchema },
  { version: 9, name: 'AKShare T2 涨停池快照表', up: migrationAkshareLimitPool },
  { version: 10, name: '投研台行业日聚合/判断/预警/台账', up: migrationDeskSchema },
  { version: 11, name: '来源能力与时效 SLA 字段', up: migrationSourceCapabilities },
  { version: 12, name: 'Agent 回合遥测/任务 lane/分享生命周期', up: migrationAgentTelemetrySchema },
  { version: 13, name: '预警深挖调查与步骤表', up: migrationDeskInvestigationSchema },
  { version: 14, name: 'Agent 记忆/研究项目/安全动作', up: migrationAgentMemorySchema },
  { version: 15, name: 'FTS5 文档与会话消息全文检索', up: migrationFtsSearch },
  { version: 16, name: '可选实时源快照表（必带延迟秒数）', up: migrationRealtimeQuotes },
  { version: 17, name: 'Agent 个人数据按账号隔离', up: migrationAgentUserScope },
  { version: 18, name: 'Agent 消息分支树（parent/selected/root）', up: migrationAgentMessageTree },
  { version: 19, name: '纸面模拟盘账本/决策卡/元数据', up: migrationPaperSchema },
  { version: 20, name: '模拟盘投资经理 agent 决策留痕与事后评估', up: migrationPaperAgentSchema },
  { version: 21, name: '两融余额日汇总（融资/融券/买入/流通市值）', up: migrationMarginOverview },
  { version: 22, name: '待深分信号部分索引', up: migrationAnalysisDeepPendingIndex },
  { version: 23, name: '场内基金交易：板别扩围与基金基础信息', up: migrationPaperFundTrading },
  { version: 24, name: '安全动作扩围到驾驶舱面板编辑', up: migrationAgentActionPanelEditTypes },
  { version: 25, name: '论点巡检与研究值守', up: migrationResearchDesk },
  { version: 26, name: '研究任务计划（Playbook）', up: migrationResearchPlay },
  { version: 27, name: '模拟盘预授权（本金/风险档位/授权哈希）', up: migrationPaperAuthorizations },
  { version: 28, name: '双 token 认证会话/刷新令牌/签名密钥配置', up: migrationDualTokenAuthSchema },
  { version: 29, name: '模拟盘基准统一为上证指数并回填净值基准快照', up: migrationPaperBenchmarkNormalization },
  { version: 30, name: '模拟盘盘中交易：盘中委托/快照成交/盘中运行槽位', up: migrationPaperIntradaySchema },
];

/** 当前代码期望的最新 schema 版本；恢复演练用它对照备份库的版本。 */
export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/** agent_action.type 的 CHECK 值列表；与 TS 联合共用 AGENT_ACTION_TYPES。 */
const AGENT_ACTION_TYPE_LIST = AGENT_ACTION_TYPES.map((type) => `'${type}'`).join(',');

/** v5：backtest_result 补 direction 列（事件极性:long/short/neutral/mixed;NULL=迁移前遗留）。
 * 幂等 ALTER 仿 v2 docurl:列已存在则跳过。方向由 runBacktest 按当日信号 sentiment 聚合写入,
 * 命中率分母只计 long/short,中性/混合/遗留不计(见 lib/market.ts 方向化 SQL)。 */
async function migrationBacktestDirection(db) {
  const cols = await db.execute({ sql: 'PRAGMA table_info(backtest_result)', args: [] });
  if (!cols.rows.some((c) => c.name === 'direction')) {
    try {
      await db.execute({ sql: 'ALTER TABLE backtest_result ADD COLUMN direction TEXT', args: [] });
    } catch { /* 并发实例已先补列 */ }
  }
}

/** v6：event_thread_signal 关联表，替代 json_each 反查线程-信号关系。 */
async function migrationEventThreadSignal(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS event_thread_signal (
      thread_id  INTEGER NOT NULL REFERENCES event_threads(id) ON DELETE CASCADE,
      signal_id  INTEGER NOT NULL REFERENCES analysis_result(id) ON DELETE CASCADE,
      PRIMARY KEY (thread_id, signal_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ets_signal ON event_thread_signal(signal_id);
    CREATE INDEX IF NOT EXISTS idx_ets_thread ON event_thread_signal(thread_id);
  `);
  const cnt = await db.execute({ sql: 'SELECT COUNT(*) AS c FROM event_thread_signal', args: [] });
  if (Number(cnt.rows[0]?.c || 0) > 0) return;
  const hasAnalysis = await db.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type='table' AND name='analysis_result' LIMIT 1",
    args: [],
  });
  if (hasAnalysis.rows.length === 0) return;
  await db.execute({
    sql: `
      INSERT OR IGNORE INTO event_thread_signal (thread_id, signal_id)
      SELECT et.id, CAST(j.value AS INTEGER)
      FROM event_threads et
      JOIN json_each(et.news_ids) AS j
      WHERE json_valid(et.news_ids)
        AND EXISTS (SELECT 1 FROM analysis_result a WHERE a.id = CAST(j.value AS INTEGER))
    `,
    args: [],
  });
}

/** v7：event_log.created_at 索引——保留清理(pruneEventLog)与按窗口聚合
 * (getEventAnalytics/getEventMetrics)都按该列过滤,无索引时埋点表膨胀后
 * 退化为全表扫描(免费额度下 reads 最先吃紧)。 */
async function migrationEventLogCreatedIndex(db) {
  try {
    await db.execute({ sql: 'CREATE INDEX IF NOT EXISTS idx_event_created ON event_log(created_at)', args: [] });
  } catch { /* 并发实例已先建索引 */ }
}

/** v8：驾驶舱。来源与文档、K 线、事实快照、版本化简报、论点、持仓、
 * 决定日志与单 worker 任务队列。全部 IF NOT EXISTS，旧库只补缺。 */
async function migrationCockpitSchema(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS symbols (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      exchange TEXT NOT NULL,
      industry_l1 TEXT,
      source_id TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trading_calendar (
      trade_date TEXT PRIMARY KEY,
      is_open INTEGER NOT NULL CHECK (is_open IN (0, 1)),
      source_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source_registry (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      tier INTEGER NOT NULL CHECK (tier BETWEEN 0 AND 3),
      kind TEXT NOT NULL,
      base_url TEXT,
      terms_url TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_success_at TEXT,
      last_error TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source_documents (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      external_id TEXT,
      title TEXT NOT NULL,
      issuer TEXT,
      document_no TEXT,
      published_at TEXT NOT NULL,
      effective_at TEXT,
      status TEXT,
      url TEXT,
      content_path TEXT,
      full_text TEXT,
      raw_hash TEXT,
      fetched_at TEXT NOT NULL,
      supersedes_id TEXT,
      metadata_json TEXT,
      is_demo INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_doc_source_external
      ON source_documents(source_id, external_id) WHERE external_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_doc_type_published ON source_documents(doc_type, published_at);
    CREATE INDEX IF NOT EXISTS idx_doc_source_published ON source_documents(source_id, published_at);

    CREATE TABLE IF NOT EXISTS market_bars (
      code TEXT NOT NULL,
      trade_date TEXT NOT NULL,
      open REAL,
      high REAL,
      low REAL,
      close REAL NOT NULL,
      volume REAL,
      amount REAL,
      adj_factor REAL,
      adjust_type TEXT NOT NULL DEFAULT 'raw',
      source_id TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (code, trade_date, adjust_type)
    );
    CREATE INDEX IF NOT EXISTS idx_bars_trade_date ON market_bars(trade_date);
    CREATE INDEX IF NOT EXISTS idx_bars_code_date ON market_bars(code, trade_date);

    CREATE TABLE IF NOT EXISTS market_overview (
      trade_date TEXT PRIMARY KEY,
      breadth_json TEXT NOT NULL,
      turnover_json TEXT NOT NULL,
      source_id TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fact_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trade_date TEXT NOT NULL,
      as_of TEXT NOT NULL,
      universe TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_fact_snapshot_hash ON fact_snapshots(content_hash);
    CREATE INDEX IF NOT EXISTS idx_fact_snapshot_date ON fact_snapshots(trade_date);

    CREATE TABLE IF NOT EXISTS validation_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER,
      check_type TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pass', 'warn', 'fail')),
      severity TEXT,
      detail_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_validation_snapshot ON validation_runs(snapshot_id);

    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      subject_code TEXT NOT NULL DEFAULT '',
      trade_date TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'superseded')),
      payload_json TEXT NOT NULL,
      fact_snapshot_id INTEGER,
      model TEXT,
      prompt_version TEXT,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      published_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_reports_kind_subject_date_version
      ON reports(kind, subject_code, trade_date, version);
    CREATE INDEX IF NOT EXISTS idx_reports_kind_date ON reports(kind, trade_date);
    CREATE INDEX IF NOT EXISTS idx_reports_published ON reports(published_at);

    CREATE TABLE IF NOT EXISTS theses (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      title TEXT NOT NULL,
      claim TEXT NOT NULL,
      horizon TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'strengthened', 'weakened', 'broken', 'review_due')),
      confidence TEXT NOT NULL,
      invalidation_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_reviewed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_theses_code ON theses(code);

    CREATE TABLE IF NOT EXISTS thesis_evidence (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thesis_id TEXT NOT NULL,
      snapshot_id INTEGER,
      direction TEXT NOT NULL CHECK (direction IN ('support', 'oppose', 'neutral')),
      fact_key TEXT,
      summary TEXT NOT NULL,
      source_document_id TEXT,
      observed_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thesis_evidence_thesis ON thesis_evidence(thesis_id);

    CREATE TABLE IF NOT EXISTS portfolio_accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'CNY',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      code TEXT NOT NULL,
      shares INTEGER NOT NULL CHECK (shares >= 0),
      avg_cost_cents INTEGER NOT NULL CHECK (avg_cost_cents >= 0),
      opened_at TEXT,
      closed_at TEXT,
      notes TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (account_id, code)
    );
    CREATE INDEX IF NOT EXISTS idx_positions_code ON positions(code);

    CREATE TABLE IF NOT EXISTS journal_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_date TEXT NOT NULL,
      code TEXT,
      action TEXT NOT NULL CHECK (action IN ('watch', 'buy', 'sell', 'hold', 'avoid', 'review')),
      thesis_id TEXT,
      reason TEXT NOT NULL,
      outcome_note TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_journal_date ON journal_entries(entry_date);

    CREATE TABLE IF NOT EXISTS watchlist_items (
      code TEXT PRIMARY KEY,
      note TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      params_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled')),
      progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
      step TEXT,
      result_json TEXT,
      error_code TEXT,
      error_message TEXT,
      idempotency_key TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      heartbeat_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_tasks_idem ON tasks(idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_tasks_status_created ON tasks(status, created_at);

    CREATE TABLE IF NOT EXISTS task_events (
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, seq)
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      severity TEXT NOT NULL CHECK (severity IN ('info', 'warn', 'critical')),
      title TEXT NOT NULL,
      body TEXT,
      deep_link TEXT,
      read_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);

    CREATE TABLE IF NOT EXISTS llm_usage (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      model TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_llm_usage_created ON llm_usage(created_at);
  `);
}

/** v9：AKShare（T2）涨停池快照。独立成表，避免覆盖 T0/T1 的广度与涨跌停统计。 */
async function migrationAkshareLimitPool(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS limit_pool (
      trade_date TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      latest_price REAL,
      pct_change REAL,
      amount REAL,
      turnover_rate REAL,
      seal_amount REAL,
      first_seal_time TEXT,
      last_seal_time TEXT,
      open_times INTEGER,
      limit_up_stats TEXT,
      streak INTEGER,
      industry TEXT,
      source_id TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (trade_date, code)
    );
    CREATE INDEX IF NOT EXISTS idx_limit_pool_date ON limit_pool(trade_date);
  `);
}

/** v10：投研台领域表。行业日聚合与判断以 scope_key 唯一（market 或 industry），
 *  预警按 dedupe_key 幂等，台账用于事后命中率评估。 */
async function migrationDeskSchema(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS industry_daily (
      trade_date TEXT NOT NULL,
      industry TEXT NOT NULL,
      members INTEGER NOT NULL DEFAULT 0,
      up_count INTEGER NOT NULL DEFAULT 0,
      down_count INTEGER NOT NULL DEFAULT 0,
      flat_count INTEGER NOT NULL DEFAULT 0,
      limit_up_count INTEGER NOT NULL DEFAULT 0,
      limit_down_count INTEGER NOT NULL DEFAULT 0,
      avg_pct REAL NOT NULL DEFAULT 0,
      median_pct REAL NOT NULL DEFAULT 0,
      breadth REAL NOT NULL DEFAULT 0,
      turnover REAL NOT NULL DEFAULT 0,
      turnover_change_pct REAL,
      amount REAL NOT NULL DEFAULT 0,
      momentum_5d REAL,
      momentum_20d REAL,
      leader_code TEXT,
      leader_name TEXT,
      leader_pct REAL,
      source_id TEXT NOT NULL,
      computed_at TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (trade_date, industry)
    );
    CREATE INDEX IF NOT EXISTS idx_industry_daily_date ON industry_daily(trade_date);

    CREATE TABLE IF NOT EXISTS industry_events (
      id TEXT PRIMARY KEY,
      trade_date TEXT NOT NULL,
      industry TEXT NOT NULL,
      event_type TEXT NOT NULL,
      source_id TEXT,
      source_ref TEXT,
      title TEXT NOT NULL,
      summary TEXT,
      impact TEXT NOT NULL DEFAULT 'neutral' CHECK (impact IN ('positive','negative','neutral','mixed')),
      severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','watch','important','critical')),
      published_at TEXT NOT NULL,
      metadata_json TEXT,
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_industry_event_ref ON industry_events(source_id, source_ref) WHERE source_ref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_industry_events_date ON industry_events(trade_date, industry);

    CREATE TABLE IF NOT EXISTS judgments (
      id TEXT PRIMARY KEY,
      trade_date TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('market','industry')),
      scope_key TEXT NOT NULL,
      industry TEXT,
      stance TEXT NOT NULL CHECK (stance IN ('bullish','neutral','bearish')),
      confidence TEXT NOT NULL CHECK (confidence IN ('low','medium','high')),
      score REAL NOT NULL DEFAULT 0,
      headline TEXT NOT NULL,
      summary TEXT NOT NULL,
      drivers_json TEXT NOT NULL,
      risks_json TEXT NOT NULL,
      review_at TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','expired','superseded')),
      version INTEGER NOT NULL DEFAULT 1,
      source_id TEXT,
      computed_at TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      UNIQUE (trade_date, scope_key, version)
    );
    CREATE INDEX IF NOT EXISTS idx_judgments_date ON judgments(trade_date, kind);
    CREATE INDEX IF NOT EXISTS idx_judgments_scope ON judgments(scope_key, trade_date DESC);

    CREATE TABLE IF NOT EXISTS judgment_evidence (
      id TEXT PRIMARY KEY,
      judgment_id TEXT NOT NULL REFERENCES judgments(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      value TEXT,
      source_id TEXT,
      source_ref TEXT,
      document_id TEXT,
      as_of TEXT,
      freshness_seconds INTEGER,
      is_citation INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_judgment_evidence_judgment ON judgment_evidence(judgment_id);

    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      trade_date TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      severity TEXT NOT NULL CHECK (severity IN ('info','watch','important','critical')),
      category TEXT NOT NULL,
      industry TEXT,
      symbol_code TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      why_now TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      judgment_id TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','expired')),
      triggered_at TEXT NOT NULL,
      expires_at TEXT,
      acknowledged_at TEXT,
      is_demo INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status, severity, triggered_at DESC);

    CREATE TABLE IF NOT EXISTS overseas_quotes (
      symbol TEXT NOT NULL,
      trade_time TEXT NOT NULL,
      price REAL NOT NULL,
      previous_close REAL,
      change_pct REAL,
      source_id TEXT NOT NULL,
      delay_minutes INTEGER,
      is_demo INTEGER NOT NULL DEFAULT 0,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (symbol, trade_time)
    );
    CREATE INDEX IF NOT EXISTS idx_overseas_quotes_time ON overseas_quotes(symbol, trade_time DESC);

    CREATE TABLE IF NOT EXISTS judgment_evaluations (
      judgment_id TEXT NOT NULL REFERENCES judgments(id) ON DELETE CASCADE,
      eval_date TEXT NOT NULL,
      horizon_days INTEGER NOT NULL,
      hit INTEGER NOT NULL CHECK (hit IN (0, 1)),
      return_pct REAL,
      benchmark_pct REAL,
      note TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (judgment_id, eval_date, horizon_days)
    );
  `);
}

/** v11：来源能力声明与时效 SLA。缺失字段视为旧来源，不做能力推断。 */
async function migrationSourceCapabilities(db) {
  await addColumnIfMissing(db, 'source_registry', 'capabilities_json', 'TEXT');
  await addColumnIfMissing(db, 'source_registry', 'freshness_sla_seconds', 'INTEGER');
}

/** v12：agent 回合表、任务分 lane、分享过期/撤销。lane 默认 core，存量任务不受影响。 */
async function migrationAgentTelemetrySchema(db) {
  await addColumnIfMissing(db, 'tasks', 'lane', "TEXT NOT NULL DEFAULT 'core'");
  await db.executeMultiple(`
    CREATE INDEX IF NOT EXISTS idx_tasks_lane_status ON tasks(lane, status, created_at);
    CREATE TABLE IF NOT EXISTS agent_turn (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','canceled')),
      model TEXT,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      compacted INTEGER NOT NULL DEFAULT 0,
      tool_calls INTEGER NOT NULL DEFAULT 0,
      steps INTEGER NOT NULL DEFAULT 0,
      feedback TEXT CHECK (feedback IN ('up','down')),
      feedback_note TEXT,
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_turn_session ON agent_turn(session_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_turn_started ON agent_turn(started_at);
  `);
  if (await tableExists(db, 'agent_share')) {
    await addColumnIfMissing(db, 'agent_share', 'expires_at', 'TEXT');
    await addColumnIfMissing(db, 'agent_share', 'revoked_at', 'TEXT');
    await db.execute({
      sql: "UPDATE agent_share SET expires_at = datetime(created_at, '+7 days') WHERE expires_at IS NULL",
      args: [],
    });
  }
  await addColumnIfMissing(db, 'llm_usage', 'agent_turn_id', 'TEXT');
  await db.execute({
    sql: 'CREATE INDEX IF NOT EXISTS idx_llm_usage_turn ON llm_usage(agent_turn_id)',
    args: [],
  });
}

/** v13：预警深挖调查。调查只读证据、不修改判断；步骤表保留工具调用摘要供复盘。 */
async function migrationDeskInvestigationSchema(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS desk_investigations (
      id TEXT PRIMARY KEY,
      alert_id TEXT,
      judgment_id TEXT,
      session_id TEXT,
      lane TEXT NOT NULL DEFAULT 'interactive' CHECK (lane IN ('core','interactive')),
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed')),
      trigger_reason TEXT NOT NULL,
      question TEXT NOT NULL,
      budget_json TEXT NOT NULL,
      progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
      steps_used INTEGER NOT NULL DEFAULT 0,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      conclusion TEXT,
      confidence TEXT CHECK (confidence IN ('low','medium','high')),
      evidence_strength TEXT CHECK (evidence_strength IN ('thin','moderate','strong')),
      feedback TEXT CHECK (feedback IN ('useful','wrong','incomplete')),
      error_message TEXT,
      dedupe_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      heartbeat_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_investigations_status ON desk_investigations(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_investigations_alert ON desk_investigations(alert_id);

    CREATE TABLE IF NOT EXISTS desk_investigation_steps (
      investigation_id TEXT NOT NULL REFERENCES desk_investigations(id) ON DELETE CASCADE,
      step_no INTEGER NOT NULL,
      kind TEXT NOT NULL,
      tool TEXT,
      args_json TEXT,
      digest TEXT,
      refs_json TEXT,
      ok INTEGER NOT NULL DEFAULT 1,
      duration_ms INTEGER,
      tokens INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (investigation_id, step_no)
    );
  `);
}

/** v14：agent 长期记忆、研究项目与待确认的安全动作。动作只记录提案，执行仍需用户确认。 */
async function migrationAgentMemorySchema(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS agent_memory (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK (scope IN ('user','project','industry','symbol')),
      project_id TEXT,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.5,
      source_session_id TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','decayed','deleted')),
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (scope, key)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_memory_scope ON agent_memory(scope, status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS agent_project (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      thesis TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
      industries_json TEXT,
      symbols_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_project_item (
      project_id TEXT NOT NULL REFERENCES agent_project(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('note','evidence','judgment','document','symbol')),
      ref_id TEXT NOT NULL,
      title TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, kind, ref_id)
    );

    CREATE TABLE IF NOT EXISTS agent_action (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      turn_id TEXT,
      type TEXT NOT NULL CHECK (type IN (${AGENT_ACTION_TYPE_LIST})),
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected','expired','failed')),
      result_json TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_action_status ON agent_action(status, created_at DESC);
  `);
}

/** v15：FTS5 全文检索。trigram 分词才能命中中文连续文本；不支持 FTS5 的
 *  引擎（Turso 新 Rust 内核）整段跳过，运行时检索自动回退 LIKE。 */
async function migrationFtsSearch(db) {
  try {
    await db.executeMultiple(`
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        doc_id UNINDEXED, title, full_text, issuer, metadata_json, tokenize='trigram'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        message_id UNINDEXED, session_id UNINDEXED, content, tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS source_documents_fts_ai AFTER INSERT ON source_documents BEGIN
        INSERT INTO docs_fts (doc_id, title, full_text, issuer, metadata_json)
        VALUES (new.id, new.title, COALESCE(new.full_text, ''), COALESCE(new.issuer, ''), COALESCE(new.metadata_json, ''));
      END;
      CREATE TRIGGER IF NOT EXISTS source_documents_fts_ad AFTER DELETE ON source_documents BEGIN
        DELETE FROM docs_fts WHERE doc_id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS source_documents_fts_au AFTER UPDATE ON source_documents BEGIN
        DELETE FROM docs_fts WHERE doc_id = old.id;
        INSERT INTO docs_fts (doc_id, title, full_text, issuer, metadata_json)
        VALUES (new.id, new.title, COALESCE(new.full_text, ''), COALESCE(new.issuer, ''), COALESCE(new.metadata_json, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS agent_message_fts_ai AFTER INSERT ON agent_message BEGIN
        INSERT INTO messages_fts (message_id, session_id, content) VALUES (new.id, new.session_id, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS agent_message_fts_ad AFTER DELETE ON agent_message BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS agent_message_fts_au AFTER UPDATE ON agent_message BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
        INSERT INTO messages_fts (message_id, session_id, content) VALUES (new.id, new.session_id, new.content);
      END;
    `)
    // 先清空再回填：迁移中断重跑时不会留下重复索引行。
    await db.execute('DELETE FROM docs_fts')
    await db.execute(`INSERT INTO docs_fts (doc_id, title, full_text, issuer, metadata_json)
      SELECT id, title, COALESCE(full_text, ''), COALESCE(issuer, ''), COALESCE(metadata_json, '') FROM source_documents`)
    await db.execute('DELETE FROM messages_fts')
    await db.execute(`INSERT INTO messages_fts (message_id, session_id, content)
      SELECT id, session_id, content FROM agent_message`)
  } catch (err) {
    console.warn('[db] FTS5 不可用，检索将回退 LIKE:', (err as Error).message)
  }
}

/** v16：可选付费源的行情快照。delay_seconds 非空，展示层永远带延迟标注。 */
async function migrationRealtimeQuotes(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS realtime_quotes (
      code TEXT NOT NULL,
      name TEXT,
      price REAL NOT NULL,
      previous_close REAL,
      change_pct REAL,
      trade_time TEXT NOT NULL,
      delay_seconds INTEGER NOT NULL,
      source_id TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      is_demo INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (code, trade_time)
    );
    CREATE INDEX IF NOT EXISTS idx_realtime_quotes_time ON realtime_quotes(code, trade_time DESC);
  `);
}

/** v17：Agent 会话/记忆/项目/动作按账号隔离。历史行 user_id 为 NULL，
 *  查询时视为 legacy 全局可见，升级后既有数据不消失。 */
async function migrationAgentUserScope(db) {
  // 逐表检查：跳过 v1 基线的遗老库可能缺 agent_session，索引不能无条件建
  const indexes: Array<[string, string]> = [
    ['agent_session', 'CREATE INDEX IF NOT EXISTS idx_agent_session_user ON agent_session(user_id, updated_at DESC)'],
    ['agent_memory', 'CREATE INDEX IF NOT EXISTS idx_agent_memory_user ON agent_memory(user_id, scope, status)'],
    ['agent_project', 'CREATE INDEX IF NOT EXISTS idx_agent_project_user ON agent_project(user_id, status, updated_at DESC)'],
    ['agent_action', 'CREATE INDEX IF NOT EXISTS idx_agent_action_user ON agent_action(user_id, status, created_at DESC)'],
  ]
  for (const [table, indexSql] of indexes) {
    if (!(await tableExists(db, table))) continue
    await addColumnIfMissing(db, table, 'user_id', 'INTEGER')
    await db.execute(indexSql)
  }
}

/** v24 重建用的建表语句：字段与 v14+v17 的完成态一致，CHECK 列表来自 AGENT_ACTION_TYPES。 */
function agentActionTableSql(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      turn_id TEXT,
      type TEXT NOT NULL CHECK (type IN (${AGENT_ACTION_TYPE_LIST})),
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected','expired','failed')),
      result_json TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      resolved_at TEXT,
      user_id INTEGER
    )`
}

/** v24：安全动作扩围到自选/研究笔记编辑。SQLite 改不了 CHECK，只能重建表；
 *  存量类型的 CHECK 都相容，直接搬列。重建走写事务并在事务内复查：并发实例
 *  后到时会看到新表直接跳过，不会删掉别人已搬好的副本。 */
async function migrationAgentActionPanelEditTypes(db) {
  const hasMain = await tableExists(db, 'agent_action')
  const hasTmp = await tableExists(db, 'agent_action_v24')
  if (!hasMain && !hasTmp) {
    // 表被带外删除：补建空表，不能把“缺表”静默记成迁移完成。
    await db.execute(agentActionTableSql('agent_action'))
  } else if (hasMain) {
    const def = await db.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_action'")
    if (String(def.rows[0]?.sql || '').includes('watchlist_add')) {
      if (hasTmp) await db.execute('DROP TABLE agent_action_v24')
    } else {
      const tx = await db.transaction('write')
      try {
        // 事务内重新判断：并发实例可能已经完成重建。
        const current = await tx.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_action'")
        if (!String(current.rows[0]?.sql || '').includes('watchlist_add')) {
          await tx.executeMultiple(`DROP TABLE IF EXISTS agent_action_v24;
            ${agentActionTableSql('agent_action_v24')};
            INSERT INTO agent_action_v24
              (id, session_id, turn_id, user_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at)
              SELECT id, session_id, turn_id, user_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at
              FROM agent_action;
            DROP TABLE agent_action;
            ALTER TABLE agent_action_v24 RENAME TO agent_action;`)
        } else if (await tableExists(tx, 'agent_action_v24')) {
          await tx.execute('DROP TABLE agent_action_v24')
        }
        await tx.commit()
      } catch (err) {
        try { await tx.rollback() } catch { /* tx already closed */ }
        throw err
      }
    }
  } else {
    // 只有副本：上次重建中断在 DROP 之后，副本已完整，改名续跑。
    try {
      await db.execute('ALTER TABLE agent_action_v24 RENAME TO agent_action')
    } catch (err) {
      if (!(await tableExists(db, 'agent_action'))) throw err
    }
  }
  // DROP TABLE 会带走旧索引；放在所有分支之后，完成态重跑也能补建。
  await db.execute('CREATE INDEX IF NOT EXISTS idx_agent_action_status ON agent_action(status, created_at DESC)')
  await db.execute('CREATE INDEX IF NOT EXISTS idx_agent_action_user ON agent_action(user_id, status, created_at DESC)')
}

/** v25：论点巡检与研究值守。agent_action 的 CHECK 再次扩围；
 *  重建逻辑与 v24 相同，但临时表与标记独立，避免改历史迁移。 */
async function migrationResearchDesk(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS thesis_audit (
      id TEXT PRIMARY KEY,
      thesis_id TEXT NOT NULL,
      thesis_updated_at TEXT,
      code TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('healthy','weakened','broken','insufficient')),
      summary TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      suggested_patch_json TEXT,
      prompt_version TEXT NOT NULL,
      model TEXT,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      applied_at TEXT,
      dismissed_at TEXT,
      applied_action_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_thesis_audit_thesis
      ON thesis_audit(thesis_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_thesis_audit_created
      ON thesis_audit(created_at);

    CREATE TABLE IF NOT EXISTS research_watch (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      codes_json TEXT NOT NULL,
      keywords_json TEXT NOT NULL,
      trigger_type TEXT NOT NULL CHECK (trigger_type IN ('news','price','alert')),
      threshold_pct REAL,
      cooldown_minutes INTEGER NOT NULL DEFAULT 720,
      daily_limit INTEGER NOT NULL DEFAULT 3,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      user_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_scan_at TEXT,
      last_hit_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_research_watch_user
      ON research_watch(user_id, enabled);
    CREATE INDEX IF NOT EXISTS idx_research_watch_enabled
      ON research_watch(enabled);

    CREATE TABLE IF NOT EXISTS research_watch_hit (
      id TEXT PRIMARY KEY,
      watch_id TEXT NOT NULL,
      trigger_key TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      refs_json TEXT,
      created_at TEXT NOT NULL,
      notified_at TEXT,
      UNIQUE(watch_id, trigger_key)
    );
    CREATE INDEX IF NOT EXISTS idx_research_watch_hit_watch
      ON research_watch_hit(watch_id, created_at DESC);
  `)
  await migrationAgentActionResearchWatchTypes(db)
}

async function migrationAgentActionResearchWatchTypes(db) {
  const hasMain = await tableExists(db, 'agent_action')
  const hasTmp = await tableExists(db, 'agent_action_v25')
  if (!hasMain && !hasTmp) {
    await db.execute(agentActionTableSql('agent_action'))
  } else if (hasMain) {
    const def = await db.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_action'")
    if (String(def.rows[0]?.sql || '').includes('research_watch_add')) {
      if (hasTmp) await db.execute('DROP TABLE agent_action_v25')
    } else {
      const tx = await db.transaction('write')
      try {
        const current = await tx.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_action'")
        if (!String(current.rows[0]?.sql || '').includes('research_watch_add')) {
          await tx.executeMultiple(`DROP TABLE IF EXISTS agent_action_v25;
            ${agentActionTableSql('agent_action_v25')};
            INSERT INTO agent_action_v25
              (id, session_id, turn_id, user_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at)
              SELECT id, session_id, turn_id, user_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at
              FROM agent_action;
            DROP TABLE agent_action;
            ALTER TABLE agent_action_v25 RENAME TO agent_action;`)
        } else if (await tableExists(tx, 'agent_action_v25')) {
          await tx.execute('DROP TABLE agent_action_v25')
        }
        await tx.commit()
      } catch (err) {
        try { await tx.rollback() } catch { /* tx already closed */ }
        throw err
      }
    }
  } else {
    try {
      await db.execute('ALTER TABLE agent_action_v25 RENAME TO agent_action')
    } catch (err) {
      if (!(await tableExists(db, 'agent_action'))) throw err
    }
  }
  await db.execute('CREATE INDEX IF NOT EXISTS idx_agent_action_status ON agent_action(status, created_at DESC)')
  await db.execute('CREATE INDEX IF NOT EXISTS idx_agent_action_user ON agent_action(user_id, status, created_at DESC)')
}

/** v26：研究任务计划复用深挖调查表。approved_at 是计划行的确认门：
 *  只有计划行（plan_json 非空）未确认时拒绝执行；旧调查与报警深挖创建即视为已确认。 */
async function migrationResearchPlay(db) {
  await addColumnIfMissing(db, 'desk_investigations', 'symbol_code', 'TEXT')
  await addColumnIfMissing(db, 'desk_investigations', 'industry', 'TEXT')
  await addColumnIfMissing(db, 'desk_investigations', 'plan_json', 'TEXT')
  await addColumnIfMissing(db, 'desk_investigations', 'approved_at', 'TEXT')
  await db.execute(
    'UPDATE desk_investigations SET approved_at = created_at WHERE approved_at IS NULL AND plan_json IS NULL',
  )
  await db.execute(
    'CREATE INDEX IF NOT EXISTS idx_investigations_symbol ON desk_investigations(symbol_code, created_at DESC)',
  )
  await migrationAgentActionResearchPlayTypes(db)
}

/** v27：全权委托的授权留痕。有效授权 = revoked_at IS NULL，每个实验最多一条。
 *  升级时只回填仍在 active 的实验：暂停即代表授权已失效，恢复需重新授权。 */
async function migrationPaperAuthorizations(db) {
  const tx = await db.transaction('write')
  try {
    await tx.executeMultiple(`
      CREATE TABLE IF NOT EXISTS paper_authorizations (
        id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL REFERENCES paper_experiments(id),
        account_id TEXT NOT NULL REFERENCES paper_accounts(id),
        principal_cents INTEGER NOT NULL CHECK (principal_cents > 0),
        risk_tier TEXT NOT NULL CHECK (risk_tier IN ('standard','conservative')),
        policy_version TEXT NOT NULL,
        policy_hash TEXT NOT NULL,
        consent_version TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_paper_authorizations_active
        ON paper_authorizations(experiment_id) WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_paper_authorizations_experiment
        ON paper_authorizations(experiment_id, granted_at DESC);
      INSERT OR IGNORE INTO paper_authorizations
        (id, experiment_id, account_id, principal_cents, risk_tier, policy_version,
         policy_hash, consent_version, granted_at, created_at)
      SELECT 'auth-backfill-' || e.id, e.id, a.id, e.initial_cash_cents, 'standard',
             e.policy_version, COALESCE(p.policy_hash, ''), 'backfill-v1',
             COALESCE(e.started_at, e.created_at), e.created_at
      FROM paper_experiments e
      JOIN paper_accounts a ON a.experiment_id = e.id AND a.kind = 'user'
      LEFT JOIN paper_policy_versions p ON p.version = e.policy_version
      WHERE e.status = 'active' AND e.initial_cash_cents > 0;
    `)
    await tx.commit()
  } catch (err) {
    try { await tx.rollback() } catch { /* tx already closed */ }
    throw err
  }
}

/** v28：双 token 认证。access JWT 校验挂在 app_auth_session（登出/改密/重放可即时撤销），
 *  refresh 轮换记录在 app_refresh_token（只存 SHA-256，used_at 支持重放检测与并发宽限），
 *  签名密钥持久化在 app_auth_config，多实例/重启后 access 仍可校验。 */
async function migrationDualTokenAuthSchema(db) {
  const tx = await db.transaction('write')
  try {
    await tx.executeMultiple(`
      CREATE TABLE IF NOT EXISTS app_auth_session (
        id         TEXT PRIMARY KEY,
        user_id    INTEGER NOT NULL REFERENCES app_account(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_auth_session_user ON app_auth_session(user_id);
      CREATE TABLE IF NOT EXISTS app_refresh_token (
        token_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES app_auth_session(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT NOT NULL,
        used_at    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_app_refresh_token_session ON app_refresh_token(session_id);
      CREATE TABLE IF NOT EXISTS app_auth_config (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    await tx.commit()
  } catch (err) {
    try { await tx.rollback() } catch { /* tx already closed */ }
    throw err
  }
}

/**
 * v29：基准统一为上证指数（000001.SH）。
 * 旧实验可能仍记着 H00300（中证全指全收益），但行情表只有价格指数，
 * 导致 benchmarkCode 查不到基准、paper_nav.benchmark_json 的 close 为 null。
 * 同时改写协议/基线 JSON，并用已有行情回填空快照（无行情时保留 null）。
 */
async function migrationPaperBenchmarkNormalization(db) {
  const target = '000001.SH';
  const canonicalProtocolBenchmark = { code: target, basis: 'price_index', note: '价格指数，不含股息' };
  const parseObject = (value) => {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const tx = await db.transaction('write');
  try {
    // paper_nav 是 append-only；迁移在事务内短暂移除 UPDATE 触发器，完成后按原样重建。
    await tx.execute('DROP TRIGGER IF EXISTS paper_nav_no_update');

    const experiments = await tx.execute({
      sql: 'SELECT id, benchmark_code, protocol_json, baseline_json FROM paper_experiments',
      args: [],
    });
    for (const row of experiments.rows) {
      const id = String(row.id);
      const protocol = parseObject(row.protocol_json);
      const baseline = parseObject(row.baseline_json);
      let protocolJson = null;
      if (protocol && protocol.benchmark?.code !== target) {
        protocol.benchmark = canonicalProtocolBenchmark;
        protocolJson = JSON.stringify(protocol);
      }
      let baselineJson = null;
      if (baseline && (baseline.benchmarkCode !== target || baseline.benchmarkBasis !== 'price_index')) {
        baseline.benchmarkCode = target;
        baseline.benchmarkBasis = 'price_index';
        baselineJson = JSON.stringify(baseline);
      }
      const codeChanged = String(row.benchmark_code || '') !== target;
      if (!protocolJson && !baselineJson && !codeChanged) continue;
      await tx.execute({
        sql: `UPDATE paper_experiments
              SET benchmark_code = ?, protocol_json = ?, baseline_json = ?
              WHERE id = ?`,
        args: [
          target,
          protocolJson ?? String(row.protocol_json || '{}'),
          baselineJson ?? String(row.baseline_json || '{}'),
          id,
        ],
      });
    }

    const navRows = await tx.execute({
      sql: 'SELECT account_id, trade_date, benchmark_json FROM paper_nav',
      args: [],
    });
    for (const row of navRows.rows) {
      const benchmark = parseObject(row.benchmark_json) || {};
      const codeChanged = benchmark.code !== target;
      const closeMissing = benchmark.closeCents == null;
      if (!codeChanged && !closeMissing) continue;
      const next: Record<string, unknown> = { ...benchmark, code: target };
      if (next.basis == null) next.basis = 'close';
      // 换了基准代码或原快照缺 close 都必须重算：旧指数的非空点位保留下来会贴错标签。
      // 口径与运行时 benchmarkReturn 一致：<= 当日最近两根，缺行情日沿用上一交易日收盘。
      const tradeDate = String(row.trade_date);
      const bars = await tx.execute({
        sql: `SELECT close FROM market_bars
              WHERE code = ? AND trade_date <= ? AND adjust_type = 'raw'
              ORDER BY trade_date DESC LIMIT 2`,
        args: [target, tradeDate],
      });
      const closeCentsAt = (index: number): number | null => {
        const value = bars.rows[index]?.close;
        if (value == null) return null;
        const n = Number(value);
        return Number.isFinite(n) ? Math.round(n * 100) : null;
      };
      const closeCents = closeCentsAt(0);
      const prevCloseCents = closeCentsAt(1);
      const returnBp = closeCents != null && prevCloseCents != null && prevCloseCents > 0
        ? Math.round((closeCents - prevCloseCents) * 10_000 / prevCloseCents)
        : null;
      next.closeCents = closeCents;
      next.prevCloseCents = prevCloseCents;
      next.returnBp = returnBp;
      await tx.execute({
        sql: 'UPDATE paper_nav SET benchmark_json = ? WHERE account_id = ? AND trade_date = ?',
        args: [JSON.stringify(next), String(row.account_id), String(row.trade_date)],
      });
    }

    await tx.executeMultiple(PAPER_NAV_NO_UPDATE_TRIGGER_SQL);
    await tx.commit()
  } catch (err) {
    try { await tx.rollback() } catch { /* tx already closed */ }
    throw err
  }
}

/**
 * v30：盘中全自动交易——paper_orders 允许无卡的盘中市价买单，paper_fills 记录快照成交的报价元数据，
 * paper_agent_runs 用 run_kind/slot 区分收盘计划与各盘中场次。
 * 三张表都是外键父表且 CHECK 不能原地扩围，只能重建：PRAGMA 在事务内无效，故事务外关外键，
 * 提交前 foreign_key_check 校验；外键关着时 RENAME 不会改写子表的 REFERENCES，子表仍指向原名。
 */
async function migrationPaperIntradaySchema(db) {
  const tables = await db.execute({
    sql: `SELECT name, sql FROM sqlite_master
          WHERE type = 'table' AND name IN ('paper_orders','paper_fills','paper_agent_runs')`,
    args: [],
  })
  const sqlByName = new Map<string, string>(
    tables.rows.map((row): [string, string] => [String(row.name), String(row.sql || '')]),
  )
  const oldOrders = sqlByName.get('paper_orders')
  const oldFills = sqlByName.get('paper_fills')
  const oldRuns = sqlByName.get('paper_agent_runs')
  const needOrders = oldOrders != null && !oldOrders.includes("'intraday_market'")
  const needFills = oldFills != null && !oldFills.includes("'intraday_quote'")
  const needRuns = oldRuns != null && !oldRuns.includes('run_kind')
  if (!needOrders && !needFills && !needRuns) return

  let fkOff = false
  try {
    await db.execute({ sql: 'PRAGMA foreign_keys = OFF', args: [] })
    fkOff = true
  } catch { /* 远程库不支持该 PRAGMA；其默认不强制外键 */ }

  try {
    const tx = await db.transaction('write')
    try {
      if (needOrders) {
        await tx.execute({ sql: 'DROP TABLE IF EXISTS paper_orders_v30', args: [] })
        await tx.executeMultiple(paperOrdersTableSql('paper_orders_v30'))
        await tx.execute({
          sql: `INSERT INTO paper_orders_v30
              (id, experiment_id, account_id, card_id, card_version, actor, symbol_code, side, order_type,
               qty, condition_op, trigger_price_cents, status, client_request_id, idempotency_key,
               request_hash, target_trade_date, off_plan_reason, reject_code, reject_detail, is_demo,
               confirmed_at, cutoff_at, settled_at, created_at, updated_at)
            SELECT id, experiment_id, account_id, card_id, card_version, actor, symbol_code, side, order_type,
               qty, condition_op, trigger_price_cents, status, client_request_id, idempotency_key,
               request_hash, target_trade_date, off_plan_reason, reject_code, reject_detail, is_demo,
               confirmed_at, cutoff_at, settled_at, created_at, updated_at
            FROM paper_orders`,
          args: [],
        })
        await tx.execute({ sql: 'DROP TABLE paper_orders', args: [] })
        await tx.execute({ sql: 'ALTER TABLE paper_orders_v30 RENAME TO paper_orders', args: [] })
        await tx.executeMultiple(`
          CREATE INDEX IF NOT EXISTS idx_paper_orders_account
            ON paper_orders(account_id, target_trade_date, status);
          CREATE INDEX IF NOT EXISTS idx_paper_orders_card
            ON paper_orders(card_id, status);
        `)
      }
      if (needFills) {
        await tx.execute({ sql: 'DROP TABLE IF EXISTS paper_fills_v30', args: [] })
        await tx.executeMultiple(paperFillsTableSql('paper_fills_v30'))
        await tx.execute({
          sql: `INSERT INTO paper_fills_v30
              (id, order_id, experiment_id, account_id, symbol_code, side, qty, price_cents, gross_cents,
               commission_cents, stamp_tax_cents, transfer_fee_cents, slippage_cents, total_fees_cents,
               trade_date, trade_time, settled_at, price_basis, price_source_id, bar_fetched_at, bar_hash,
               snapshot_id, quote_trade_time, quote_source_id, quote_delay_seconds, is_demo, created_at)
            SELECT id, order_id, experiment_id, account_id, symbol_code, side, qty, price_cents, gross_cents,
               commission_cents, stamp_tax_cents, transfer_fee_cents, slippage_cents, total_fees_cents,
               trade_date, trade_time, settled_at, price_basis, price_source_id, bar_fetched_at, bar_hash,
               snapshot_id, NULL, NULL, NULL, is_demo, created_at
            FROM paper_fills`,
          args: [],
        })
        await tx.execute({ sql: 'DROP TABLE paper_fills', args: [] })
        await tx.execute({ sql: 'ALTER TABLE paper_fills_v30 RENAME TO paper_fills', args: [] })
        await tx.executeMultiple(`
          CREATE INDEX IF NOT EXISTS idx_paper_fills_account
            ON paper_fills(account_id, trade_date, symbol_code);
          CREATE TRIGGER IF NOT EXISTS paper_fills_no_update
            BEFORE UPDATE ON paper_fills
            BEGIN SELECT RAISE(ABORT, 'paper_fills is append-only'); END;
          CREATE TRIGGER IF NOT EXISTS paper_fills_no_delete
            BEFORE DELETE ON paper_fills
            BEGIN SELECT RAISE(ABORT, 'paper_fills is append-only'); END;
        `)
      }
      if (needRuns) {
        await tx.execute({ sql: 'DROP TABLE IF EXISTS paper_agent_runs_v30', args: [] })
        await tx.executeMultiple(paperAgentRunsTableSql('paper_agent_runs_v30'))
        await tx.execute({
          sql: `INSERT INTO paper_agent_runs_v30
              (id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status,
               model, prompt_version, input_json, raw_response, market_view, review, decisions_json,
               usage_json, error_code, error_message, run_kind, slot, created_at, completed_at)
            SELECT id, experiment_id, account_id, bars_date, plan_trade_date, trigger_source, status,
               model, prompt_version, input_json, raw_response, market_view, review, decisions_json,
               usage_json, error_code, error_message, 'close_plan', '', created_at, completed_at
            FROM paper_agent_runs`,
          args: [],
        })
        await tx.execute({ sql: 'DROP TABLE paper_agent_runs', args: [] })
        await tx.execute({ sql: 'ALTER TABLE paper_agent_runs_v30 RENAME TO paper_agent_runs', args: [] })
        await tx.executeMultiple(`
          CREATE INDEX IF NOT EXISTS idx_paper_agent_runs_experiment
            ON paper_agent_runs(experiment_id, bars_date DESC);
        `)
      }
      let fkRows: unknown[] | null = null
      try {
        const fk = await tx.execute({ sql: 'PRAGMA foreign_key_check', args: [] })
        fkRows = fk.rows
      } catch { /* 远程库不支持该 PRAGMA 时跳过校验 */ }
      if (fkRows && fkRows.length) {
        throw new Error(`模拟盘表重建后外键校验失败: ${JSON.stringify(fkRows.slice(0, 3))}`)
      }
      await tx.commit()
    } catch (err) {
      try { await tx.rollback() } catch { /* tx already closed */ }
      throw err
    }
  } finally {
    if (fkOff) {
      try { await db.execute({ sql: 'PRAGMA foreign_keys = ON', args: [] }) } catch { /* 忽略 */ }
    }
  }
}

async function migrationAgentActionResearchPlayTypes(db) {
  const hasMain = await tableExists(db, 'agent_action')
  const hasTmp = await tableExists(db, 'agent_action_v26')
  if (!hasMain && !hasTmp) {
    await db.execute(agentActionTableSql('agent_action'))
  } else if (hasMain) {
    const def = await db.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_action'")
    if (String(def.rows[0]?.sql || '').includes('research_play_add')) {
      if (hasTmp) await db.execute('DROP TABLE agent_action_v26')
    } else {
      const tx = await db.transaction('write')
      try {
        const current = await tx.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_action'")
        if (!String(current.rows[0]?.sql || '').includes('research_play_add')) {
          await tx.executeMultiple(`DROP TABLE IF EXISTS agent_action_v26;
            ${agentActionTableSql('agent_action_v26')};
            INSERT INTO agent_action_v26
              (id, session_id, turn_id, user_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at)
              SELECT id, session_id, turn_id, user_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at
              FROM agent_action;
            DROP TABLE agent_action;
            ALTER TABLE agent_action_v26 RENAME TO agent_action;`)
        } else if (await tableExists(tx, 'agent_action_v26')) {
          await tx.execute('DROP TABLE agent_action_v26')
        }
        await tx.commit()
      } catch (err) {
        try { await tx.rollback() } catch { /* tx already closed */ }
        throw err
      }
    }
  } else {
    try {
      await db.execute('ALTER TABLE agent_action_v26 RENAME TO agent_action')
    } catch (err) {
      if (!(await tableExists(db, 'agent_action'))) throw err
    }
  }
  await db.execute('CREATE INDEX IF NOT EXISTS idx_agent_action_status ON agent_action(status, created_at DESC)')
  await db.execute('CREATE INDEX IF NOT EXISTS idx_agent_action_user ON agent_action(user_id, status, created_at DESC)')
}

/** v18：消息分支树。存量线性会话回填 parent/selected_child；
 *  旧压缩摘要（落在末尾）重新置为根，保持“摘要 + 最近消息”的既有可见顺序。 */
async function migrationAgentMessageTree(db) {
  if (!(await tableExists(db, 'agent_session')) || !(await tableExists(db, 'agent_message'))) return;
  await addColumnIfMissing(db, 'agent_session', 'root_message_id', 'INTEGER');
  await addColumnIfMissing(db, 'agent_message', 'parent_id', 'INTEGER');
  await addColumnIfMissing(db, 'agent_message', 'selected_child_id', 'INTEGER');
  await db.execute('CREATE INDEX IF NOT EXISTS idx_msg_parent ON agent_message(session_id, parent_id)');

  const sessions = await db.execute({
    sql: 'SELECT id FROM agent_session WHERE root_message_id IS NULL',
    args: [],
  });
  if (sessions.rows.length === 0) return;
  const tx = await db.transaction('write');
  try {
    for (const s of sessions.rows) {
      const sid = rowId(s.id);
      const msgs = await tx.execute({
        sql: 'SELECT id, role, content, meta, parent_id, selected_child_id FROM agent_message WHERE session_id = ? ORDER BY id ASC',
        args: [sid],
      });
      if (msgs.rows.length === 0) continue;
      // 已有分支结构（迁移中断后重跑）不要覆盖
      if (msgs.rows.some((m) => m.parent_id != null || m.selected_child_id != null)) continue;

      const summaries: number[] = [];
      const chain: number[] = [];
      for (const m of msgs.rows) {
        const meta = parseJsonOrNull(m.meta as string) as { contextCompact?: boolean } | null;
        if (m.role === 'system' && meta?.contextCompact) summaries.push(rowId(m.id));
        else chain.push(rowId(m.id));
      }

      const summaryId = summaries.length > 0 ? summaries[summaries.length - 1] : null;
      const rootId = summaryId ?? chain[0];
      if (rootId == null) continue;
      for (let i = 0; i < chain.length; i++) {
        const parent = summaryId != null && i === 0 ? summaryId : chain[i - 1] ?? null;
        await tx.execute({
          sql: 'UPDATE agent_message SET parent_id = ?, selected_child_id = ? WHERE id = ?',
          args: [parent, chain[i + 1] ?? null, chain[i]],
        });
      }
      if (summaryId != null) {
        await tx.execute({
          sql: 'UPDATE agent_message SET parent_id = NULL, selected_child_id = ? WHERE id = ?',
          args: [chain[0] ?? null, summaryId],
        });
      }
      await tx.execute({
        sql: 'UPDATE agent_session SET root_message_id = ? WHERE id = ?',
        args: [rootId, sid],
      });
    }
    await tx.commit();
  } catch (err) {
    try { await tx.rollback(); } catch { /* 已失效的事务 */ }
    throw err;
  }
}

/**
 * v19：纸面模拟盘。
 * 账本只追加（现金流水/成交/批次平仓/事件/审计禁止 UPDATE/DELETE），
 * 持仓与净值是物化表，可由事件与批次重建；确认时冻结现金/股数。
 */
async function migrationPaperSchema(db) {
  const tx = await db.transaction('write');
  try {
    await tx.executeMultiple(`
      CREATE TABLE IF NOT EXISTS paper_policy_versions (
        version       TEXT PRIMARY KEY,
        policy_json   TEXT NOT NULL,
        policy_hash   TEXT NOT NULL,
        is_active     INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0,1)),
        created_at    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paper_experiments (
        id                 TEXT PRIMARY KEY,
        name               TEXT NOT NULL,
        protocol_version   TEXT NOT NULL,
        policy_version     TEXT NOT NULL REFERENCES paper_policy_versions(version),
        benchmark_code     TEXT NOT NULL,
        initial_cash_cents INTEGER NOT NULL CHECK (initial_cash_cents > 0),
        status             TEXT NOT NULL CHECK (status IN ('planned','active','paused','closed')),
        protocol_json      TEXT NOT NULL DEFAULT '{}',
        baseline_json      TEXT NOT NULL DEFAULT '{}',
        started_at         TEXT,
        planned_end_at     TEXT,
        ended_at           TEXT,
        valid_days         INTEGER NOT NULL DEFAULT 0 CHECK (valid_days >= 0),
        pause_reason       TEXT,
        reset_count        INTEGER NOT NULL DEFAULT 0 CHECK (reset_count >= 0),
        reset_of           TEXT REFERENCES paper_experiments(id),
        config_json        TEXT NOT NULL DEFAULT '{}',
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paper_accounts (
        id                 TEXT PRIMARY KEY,
        experiment_id      TEXT NOT NULL REFERENCES paper_experiments(id),
        kind               TEXT NOT NULL CHECK (kind IN ('user','shadow')),
        name               TEXT NOT NULL,
        initial_cash_cents INTEGER NOT NULL CHECK (initial_cash_cents > 0),
        cash_cents         INTEGER NOT NULL CHECK (cash_cents >= 0),
        status             TEXT NOT NULL CHECK (status IN ('active','paused','closed')),
        is_demo            INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
        created_at         TEXT NOT NULL,
        closed_at          TEXT,
        UNIQUE (experiment_id, kind)
      );

      CREATE TABLE IF NOT EXISTS paper_snapshots (
        id                   TEXT PRIMARY KEY,
        experiment_id        TEXT NOT NULL REFERENCES paper_experiments(id),
        as_of                TEXT NOT NULL,
        trade_date           TEXT NOT NULL,
        universe_json        TEXT NOT NULL,
        dataset_version      TEXT NOT NULL,
        source_manifest_json TEXT NOT NULL,
        quality_json         TEXT NOT NULL,
        facts_json           TEXT NOT NULL,
        content_hash         TEXT NOT NULL,
        is_demo              INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
        created_at           TEXT NOT NULL,
        UNIQUE (experiment_id, trade_date, as_of)
      );

      CREATE TABLE IF NOT EXISTS paper_symbol_meta (
        symbol_code      TEXT NOT NULL,
        valid_from       TEXT NOT NULL,
        valid_to         TEXT,
        name             TEXT NOT NULL,
        exchange         TEXT NOT NULL,
        board            TEXT NOT NULL CHECK (board IN ('main_sh','main_sz','star','chinext','bse','fund_sh','fund_sz')),
        industry_code    TEXT,
        industry_name    TEXT,
        is_st            INTEGER NOT NULL DEFAULT 0 CHECK (is_st IN (0,1)),
        lot_size         INTEGER NOT NULL CHECK (lot_size > 0),
        limit_pct_bp     INTEGER CHECK (limit_pct_bp IS NULL OR limit_pct_bp > 0),
        no_price_limit   INTEGER NOT NULL DEFAULT 0 CHECK (no_price_limit IN (0,1)),
        listed_at        TEXT,
        delisted_at      TEXT,
        source_id        TEXT NOT NULL,
        meta_hash        TEXT NOT NULL,
        PRIMARY KEY (symbol_code, valid_from)
      );

      CREATE TABLE IF NOT EXISTS paper_symbol_industry_history (
        symbol_code   TEXT NOT NULL,
        industry_code TEXT NOT NULL,
        industry_name TEXT NOT NULL,
        valid_from    TEXT NOT NULL,
        valid_to      TEXT,
        source_id     TEXT NOT NULL,
        PRIMARY KEY (symbol_code, valid_from)
      );

      CREATE TABLE IF NOT EXISTS paper_limit_price_daily (
        symbol_code      TEXT NOT NULL,
        trade_date       TEXT NOT NULL,
        limit_up_cents   INTEGER NOT NULL CHECK (limit_up_cents > 0),
        limit_down_cents INTEGER NOT NULL CHECK (limit_down_cents > 0),
        source_id        TEXT NOT NULL,
        fetched_at       TEXT NOT NULL,
        PRIMARY KEY (symbol_code, trade_date)
      );

      CREATE TABLE IF NOT EXISTS paper_market_status_daily (
        symbol_code   TEXT NOT NULL,
        trade_date    TEXT NOT NULL,
        is_suspended  INTEGER NOT NULL DEFAULT 0 CHECK (is_suspended IN (0,1)),
        is_st         INTEGER NOT NULL DEFAULT 0 CHECK (is_st IN (0,1)),
        status_source TEXT NOT NULL,
        fetched_at    TEXT NOT NULL,
        PRIMARY KEY (symbol_code, trade_date)
      );

      CREATE TABLE IF NOT EXISTS paper_universe (
        experiment_id TEXT NOT NULL REFERENCES paper_experiments(id),
        symbol_code   TEXT NOT NULL,
        source        TEXT NOT NULL CHECK (source IN ('watchlist','system','holding')),
        reason        TEXT,
        added_at      TEXT NOT NULL,
        removed_at    TEXT,
        PRIMARY KEY (experiment_id, symbol_code)
      );

      CREATE TABLE IF NOT EXISTS paper_corporate_actions (
        id                       TEXT PRIMARY KEY,
        symbol_code              TEXT NOT NULL,
        kind                     TEXT NOT NULL CHECK (kind IN ('dividend','bonus','split','rights')),
        announcement_date        TEXT,
        record_date              TEXT,
        ex_date                  TEXT NOT NULL,
        pay_date                 TEXT,
        cash_per_share_cents     INTEGER NOT NULL DEFAULT 0 CHECK (cash_per_share_cents >= 0),
        bonus_per_10             INTEGER NOT NULL DEFAULT 0 CHECK (bonus_per_10 >= 0),
        split_ratio_num          INTEGER NOT NULL DEFAULT 1 CHECK (split_ratio_num > 0),
        split_ratio_den          INTEGER NOT NULL DEFAULT 1 CHECK (split_ratio_den > 0),
        source_id                TEXT NOT NULL,
        raw_json                 TEXT NOT NULL DEFAULT '{}',
        created_at               TEXT NOT NULL,
        UNIQUE (symbol_code, ex_date, kind, source_id)
      );

      CREATE TABLE IF NOT EXISTS paper_decision_cards (
        id                    TEXT PRIMARY KEY,
        experiment_id         TEXT NOT NULL REFERENCES paper_experiments(id),
        card_version          INTEGER NOT NULL DEFAULT 1 CHECK (card_version >= 1),
        trade_date            TEXT NOT NULL,
        symbol_code           TEXT NOT NULL,
        snapshot_id           TEXT NOT NULL REFERENCES paper_snapshots(id),
        policy_version        TEXT NOT NULL REFERENCES paper_policy_versions(version),
        status                TEXT NOT NULL CHECK (status IN ('active','triggered','confirmed','executed','not_triggered','invalidated','expired','dismissed')),
        stance                TEXT NOT NULL CHECK (stance IN ('observe','candidate','caution','avoid')),
        horizon               TEXT NOT NULL CHECK (horizon IN ('short','swing','medium')),
        thesis                TEXT NOT NULL,
        trigger_basis         TEXT NOT NULL CHECK (trigger_basis IN ('prev_close','event','open_auction')),
        trigger_op            TEXT CHECK (trigger_op IN ('lte','gte')),
        trigger_price_cents   INTEGER CHECK (trigger_price_cents IS NULL OR trigger_price_cents > 0),
        stop_price_cents      INTEGER CHECK (stop_price_cents IS NULL OR stop_price_cents > 0),
        max_loss_cents        INTEGER CHECK (max_loss_cents IS NULL OR max_loss_cents >= 0),
        max_position_pct_bp   INTEGER CHECK (max_position_pct_bp IS NULL OR max_position_pct_bp BETWEEN 0 AND 10000),
        confidence_score      INTEGER NOT NULL CHECK (confidence_score BETWEEN 0 AND 100),
        confidence_inputs_json TEXT NOT NULL,
        evidence_json         TEXT NOT NULL,
        counter_evidence_json TEXT NOT NULL DEFAULT '[]',
        invalidation          TEXT NOT NULL,
        review_date           TEXT,
        expires_at            TEXT NOT NULL,
        dismissed_reason      TEXT,
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_paper_cards_experiment
        ON paper_decision_cards(experiment_id, trade_date DESC, status);
      CREATE INDEX IF NOT EXISTS idx_paper_cards_symbol
        ON paper_decision_cards(symbol_code, trade_date DESC);

      CREATE TABLE IF NOT EXISTS paper_card_events (
        card_id     TEXT NOT NULL REFERENCES paper_decision_cards(id),
        seq         INTEGER NOT NULL,
        event_type  TEXT NOT NULL,
        from_status TEXT,
        to_status   TEXT,
        payload_json TEXT,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (card_id, seq)
      );

      ${paperOrdersTableSql('paper_orders')};

      CREATE INDEX IF NOT EXISTS idx_paper_orders_account
        ON paper_orders(account_id, target_trade_date, status);
      CREATE INDEX IF NOT EXISTS idx_paper_orders_card
        ON paper_orders(card_id, status);

      CREATE TABLE IF NOT EXISTS paper_order_events (
        order_id    TEXT NOT NULL REFERENCES paper_orders(id),
        seq         INTEGER NOT NULL,
        event_type  TEXT NOT NULL,
        from_status TEXT,
        to_status   TEXT,
        payload_json TEXT,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (order_id, seq)
      );

      ${paperFillsTableSql('paper_fills')};

      CREATE INDEX IF NOT EXISTS idx_paper_fills_account
        ON paper_fills(account_id, trade_date, symbol_code);

      CREATE TABLE IF NOT EXISTS paper_reservations (
        id           TEXT PRIMARY KEY,
        account_id   TEXT NOT NULL REFERENCES paper_accounts(id),
        order_id     TEXT NOT NULL REFERENCES paper_orders(id),
        kind         TEXT NOT NULL CHECK (kind IN ('cash','shares')),
        symbol_code  TEXT,
        amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
        qty          INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
        status       TEXT NOT NULL CHECK (status IN ('held','released','consumed')),
        created_at   TEXT NOT NULL,
        released_at  TEXT,
        CHECK ((kind = 'cash' AND amount_cents > 0) OR (kind = 'shares' AND qty > 0)),
        UNIQUE (order_id, kind)
      );

      CREATE INDEX IF NOT EXISTS idx_paper_reservations_account
        ON paper_reservations(account_id, status);

      CREATE TABLE IF NOT EXISTS paper_tax_lots (
        id               TEXT PRIMARY KEY,
        account_id       TEXT NOT NULL REFERENCES paper_accounts(id),
        symbol_code      TEXT NOT NULL,
        open_fill_id     TEXT NOT NULL REFERENCES paper_fills(id),
        open_date        TEXT NOT NULL,
        qty              INTEGER NOT NULL CHECK (qty > 0),
        cost_total_cents INTEGER NOT NULL CHECK (cost_total_cents > 0),
        created_at       TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_paper_lots_account
        ON paper_tax_lots(account_id, symbol_code, open_date);

      CREATE TABLE IF NOT EXISTS paper_lot_closes (
        id                 TEXT PRIMARY KEY,
        sell_fill_id       TEXT NOT NULL REFERENCES paper_fills(id),
        lot_id             TEXT NOT NULL REFERENCES paper_tax_lots(id),
        qty                INTEGER NOT NULL CHECK (qty > 0),
        cost_cents         INTEGER NOT NULL CHECK (cost_cents >= 0),
        proceeds_cents     INTEGER NOT NULL CHECK (proceeds_cents >= 0),
        realized_pnl_cents INTEGER NOT NULL,
        holding_days       INTEGER NOT NULL CHECK (holding_days >= 0),
        dividend_tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (dividend_tax_cents >= 0),
        created_at         TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_paper_closes_fill
        ON paper_lot_closes(sell_fill_id);

      CREATE TABLE IF NOT EXISTS paper_cash_entries (
        id                  TEXT PRIMARY KEY,
        account_id          TEXT NOT NULL REFERENCES paper_accounts(id),
        kind                TEXT NOT NULL CHECK (kind IN ('initial','buy','sell','fee','tax','dividend','dividend_tax','adjustment')),
        amount_cents        INTEGER NOT NULL,
        balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
        ref_type            TEXT NOT NULL,
        ref_id              TEXT NOT NULL,
        order_id            TEXT,
        fill_id             TEXT,
        trade_date          TEXT NOT NULL,
        memo                TEXT,
        created_at          TEXT NOT NULL,
        UNIQUE (ref_type, ref_id, kind)
      );

      CREATE INDEX IF NOT EXISTS idx_paper_cash_account
        ON paper_cash_entries(account_id, trade_date);

      CREATE TABLE IF NOT EXISTS paper_positions (
        account_id       TEXT NOT NULL REFERENCES paper_accounts(id),
        symbol_code      TEXT NOT NULL,
        total_qty        INTEGER NOT NULL DEFAULT 0 CHECK (total_qty >= 0),
        available_qty    INTEGER NOT NULL DEFAULT 0 CHECK (available_qty >= 0),
        frozen_qty       INTEGER NOT NULL DEFAULT 0 CHECK (frozen_qty >= 0),
        avg_cost_cents   INTEGER NOT NULL DEFAULT 0 CHECK (avg_cost_cents >= 0),
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (account_id, symbol_code),
        CHECK (available_qty + frozen_qty = total_qty)
      );

      CREATE TABLE IF NOT EXISTS paper_nav (
        account_id           TEXT NOT NULL REFERENCES paper_accounts(id),
        trade_date           TEXT NOT NULL,
        cash_cents           INTEGER NOT NULL CHECK (cash_cents >= 0),
        frozen_cash_cents    INTEGER NOT NULL DEFAULT 0 CHECK (frozen_cash_cents >= 0),
        market_value_cents   INTEGER NOT NULL DEFAULT 0 CHECK (market_value_cents >= 0),
        total_equity_cents   INTEGER NOT NULL CHECK (total_equity_cents >= 0),
        daily_return_bp      INTEGER,
        drawdown_bp          INTEGER,
        benchmark_json       TEXT NOT NULL DEFAULT '{}',
        quality              TEXT NOT NULL DEFAULT 'pass' CHECK (quality IN ('pass','warn','fail')),
        is_demo              INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1)),
        created_at           TEXT NOT NULL,
        PRIMARY KEY (account_id, trade_date)
      );

      CREATE TABLE IF NOT EXISTS paper_risk_events (
        id               TEXT PRIMARY KEY,
        account_id       TEXT NOT NULL REFERENCES paper_accounts(id),
        order_id         TEXT,
        card_id          TEXT,
        rule             TEXT NOT NULL,
        severity         TEXT NOT NULL CHECK (severity IN ('info','warn','block')),
        threshold_value  REAL,
        actual_value     REAL,
        action           TEXT NOT NULL,
        message          TEXT NOT NULL,
        detail_json      TEXT NOT NULL DEFAULT '{}',
        data_quality     TEXT NOT NULL DEFAULT 'pass',
        ref_type         TEXT,
        ref_id           TEXT,
        created_at       TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_paper_risk_account
        ON paper_risk_events(account_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS paper_risk_state (
        account_id         TEXT PRIMARY KEY REFERENCES paper_accounts(id),
        kill_switch        INTEGER NOT NULL DEFAULT 0 CHECK (kill_switch IN (0,1)),
        kill_reason        TEXT,
        kill_since         TEXT,
        missing_price_since TEXT,
        data_quality       TEXT NOT NULL DEFAULT 'pass' CHECK (data_quality IN ('pass','warn','fail')),
        release_after_date TEXT,
        last_evaluated_at  TEXT,
        updated_at         TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paper_reconciliations (
        id            TEXT PRIMARY KEY,
        account_id    TEXT NOT NULL REFERENCES paper_accounts(id),
        trade_date    TEXT NOT NULL,
        status        TEXT NOT NULL CHECK (status IN ('pass','fail','missing_price')),
        diffs_json    TEXT NOT NULL DEFAULT '[]',
        identities_json TEXT NOT NULL DEFAULT '{}',
        mismatch_cents INTEGER NOT NULL DEFAULT 0 CHECK (mismatch_cents >= 0),
        created_at    TEXT NOT NULL,
        UNIQUE (account_id, trade_date)
      );

      CREATE TABLE IF NOT EXISTS paper_reviews (
        id               TEXT PRIMARY KEY,
        experiment_id    TEXT NOT NULL REFERENCES paper_experiments(id),
        kind             TEXT NOT NULL CHECK (kind IN ('daily','weekly')),
        period_start     TEXT NOT NULL,
        period_end       TEXT NOT NULL,
        facts_json       TEXT NOT NULL,
        narrative        TEXT,
        actual_nav_cents INTEGER,
        shadow_nav_cents INTEGER,
        execution_rate_bp INTEGER,
        deviations_json  TEXT NOT NULL DEFAULT '[]',
        created_at       TEXT NOT NULL,
        UNIQUE (experiment_id, kind, period_end)
      );

      CREATE TABLE IF NOT EXISTS paper_dividend_entitlements (
        id                  TEXT PRIMARY KEY,
        account_id          TEXT NOT NULL REFERENCES paper_accounts(id),
        corporate_action_id TEXT NOT NULL REFERENCES paper_corporate_actions(id),
        lot_id              TEXT NOT NULL REFERENCES paper_tax_lots(id),
        symbol_code         TEXT NOT NULL,
        record_date         TEXT NOT NULL,
        qty                 INTEGER NOT NULL CHECK (qty > 0),
        cash_cents          INTEGER NOT NULL CHECK (cash_cents >= 0),
        tax_status          TEXT NOT NULL CHECK (tax_status IN ('pending','withheld','exempt')),
        paid_at             TEXT,
        created_at          TEXT NOT NULL,
        UNIQUE (account_id, corporate_action_id, lot_id)
      );

      CREATE TABLE IF NOT EXISTS paper_decision_outcomes (
        id                  TEXT PRIMARY KEY,
        card_id             TEXT NOT NULL REFERENCES paper_decision_cards(id),
        evaluate_date       TEXT NOT NULL,
        horizon_days        INTEGER NOT NULL CHECK (horizon_days IN (5,20,60)),
        return_bp           INTEGER,
        benchmark_return_bp INTEGER,
        alpha_bp            INTEGER,
        max_adverse_bp      INTEGER,
        hit                 INTEGER CHECK (hit IN (0,1)),
        reason_class        TEXT,
        invalidation_hit    INTEGER CHECK (invalidation_hit IN (0,1)),
        notes               TEXT,
        data_quality        TEXT NOT NULL DEFAULT 'pass',
        evaluated_at        TEXT NOT NULL,
        UNIQUE (card_id, horizon_days)
      );

      CREATE TABLE IF NOT EXISTS paper_audit_log (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        actor        TEXT NOT NULL,
        action       TEXT NOT NULL,
        entity_type  TEXT NOT NULL,
        entity_id    TEXT,
        request_hash TEXT,
        task_id      TEXT,
        card_id      TEXT,
        order_id     TEXT,
        payload_json TEXT,
        prev_hash    TEXT,
        hash         TEXT NOT NULL,
        created_at   TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_paper_audit_entity
        ON paper_audit_log(entity_type, entity_id, id);

      CREATE TRIGGER IF NOT EXISTS paper_cash_entries_no_update
        BEFORE UPDATE ON paper_cash_entries
        BEGIN SELECT RAISE(ABORT, 'paper_cash_entries is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_cash_entries_no_delete
        BEFORE DELETE ON paper_cash_entries
        BEGIN SELECT RAISE(ABORT, 'paper_cash_entries is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_fills_no_update
        BEFORE UPDATE ON paper_fills
        BEGIN SELECT RAISE(ABORT, 'paper_fills is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_fills_no_delete
        BEFORE DELETE ON paper_fills
        BEGIN SELECT RAISE(ABORT, 'paper_fills is append-only'); END;
      ${PAPER_NAV_NO_UPDATE_TRIGGER_SQL}
      CREATE TRIGGER IF NOT EXISTS paper_nav_no_delete
        BEFORE DELETE ON paper_nav
        BEGIN SELECT RAISE(ABORT, 'paper_nav is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_snapshots_no_update
        BEFORE UPDATE ON paper_snapshots
        BEGIN SELECT RAISE(ABORT, 'paper_snapshots is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_snapshots_no_delete
        BEFORE DELETE ON paper_snapshots
        BEGIN SELECT RAISE(ABORT, 'paper_snapshots is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_lot_closes_no_update
        BEFORE UPDATE ON paper_lot_closes
        BEGIN SELECT RAISE(ABORT, 'paper_lot_closes is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_lot_closes_no_delete
        BEFORE DELETE ON paper_lot_closes
        BEGIN SELECT RAISE(ABORT, 'paper_lot_closes is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_order_events_no_update
        BEFORE UPDATE ON paper_order_events
        BEGIN SELECT RAISE(ABORT, 'paper_order_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_order_events_no_delete
        BEFORE DELETE ON paper_order_events
        BEGIN SELECT RAISE(ABORT, 'paper_order_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_card_events_no_update
        BEFORE UPDATE ON paper_card_events
        BEGIN SELECT RAISE(ABORT, 'paper_card_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_card_events_no_delete
        BEFORE DELETE ON paper_card_events
        BEGIN SELECT RAISE(ABORT, 'paper_card_events is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_audit_log_no_update
        BEFORE UPDATE ON paper_audit_log
        BEGIN SELECT RAISE(ABORT, 'paper_audit_log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS paper_audit_log_no_delete
        BEFORE DELETE ON paper_audit_log
        BEGIN SELECT RAISE(ABORT, 'paper_audit_log is append-only'); END;
    `);
    await tx.commit();
  } catch (err) {
    try { await tx.rollback(); } catch { /* 已失效的事务 */ }
    throw err;
  }
}

/** v20：投资经理 agent 的完整证据链——输入快照、每次模型尝试、结构化决策、执行事件与事后收益。
 *  运行/决策/事件只追加；outcomes 是可重算的派生结果，按 (decision, horizon) 覆盖更新。 */
async function migrationPaperAgentSchema(db) {
  const tx = await db.transaction('write');
  try {
    await tx.executeMultiple(`
      ${paperAgentRunsTableSql('paper_agent_runs')};

      CREATE INDEX IF NOT EXISTS idx_paper_agent_runs_experiment
        ON paper_agent_runs(experiment_id, bars_date DESC);

      CREATE TABLE IF NOT EXISTS paper_agent_attempts (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id        TEXT NOT NULL REFERENCES paper_agent_runs(id),
        attempt_no    INTEGER NOT NULL CHECK (attempt_no > 0),
        raw_response  TEXT,
        error_message TEXT,
        usage_json    TEXT,
        created_at    TEXT NOT NULL,
        UNIQUE (run_id, attempt_no)
      );

      CREATE TABLE IF NOT EXISTS paper_agent_decisions (
        id                    TEXT PRIMARY KEY,
        run_id                TEXT NOT NULL REFERENCES paper_agent_runs(id),
        experiment_id         TEXT NOT NULL REFERENCES paper_experiments(id),
        account_id            TEXT NOT NULL REFERENCES paper_accounts(id),
        seq                   INTEGER NOT NULL CHECK (seq > 0),
        symbol_code           TEXT NOT NULL,
        symbol_name           TEXT,
        action                TEXT NOT NULL CHECK (action IN ('buy','add','reduce','exit','hold','avoid')),
        conviction            INTEGER NOT NULL CHECK (conviction BETWEEN 0 AND 100),
        thesis                TEXT NOT NULL,
        evidence_json         TEXT NOT NULL DEFAULT '[]',
        counter_evidence_json TEXT NOT NULL DEFAULT '[]',
        invalidation          TEXT NOT NULL,
        planned_qty           INTEGER,
        planned_price_cents   INTEGER,
        stop_price_cents      INTEGER,
        position_qty_before   INTEGER NOT NULL DEFAULT 0 CHECK (position_qty_before >= 0),
        card_id               TEXT REFERENCES paper_decision_cards(id),
        order_id              TEXT REFERENCES paper_orders(id),
        status                TEXT NOT NULL CHECK (status IN ('planned','noted','executed','skipped','rejected')),
        status_reason         TEXT,
        decided_for_date      TEXT NOT NULL,
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        UNIQUE (run_id, symbol_code)
      );

      CREATE INDEX IF NOT EXISTS idx_paper_agent_decisions_experiment
        ON paper_agent_decisions(experiment_id, decided_for_date DESC);
      CREATE INDEX IF NOT EXISTS idx_paper_agent_decisions_symbol
        ON paper_agent_decisions(symbol_code, decided_for_date DESC);

      CREATE TABLE IF NOT EXISTS paper_agent_events (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id       TEXT NOT NULL REFERENCES paper_agent_runs(id),
        decision_id  TEXT REFERENCES paper_agent_decisions(id),
        kind         TEXT NOT NULL,
        message      TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at   TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_paper_agent_events_run
        ON paper_agent_events(run_id, id);

      CREATE TABLE IF NOT EXISTS paper_agent_outcomes (
        decision_id          TEXT NOT NULL REFERENCES paper_agent_decisions(id),
        horizon_days         INTEGER NOT NULL CHECK (horizon_days IN (1,5,20)),
        entry_date           TEXT NOT NULL,
        evaluate_date        TEXT,
        entry_price_cents    INTEGER,
        end_price_cents      INTEGER,
        return_bp            INTEGER,
        benchmark_return_bp  INTEGER,
        alpha_bp             INTEGER,
        max_favorable_bp     INTEGER,
        max_adverse_bp       INTEGER,
        direction_hit        INTEGER CHECK (direction_hit IN (0,1)),
        alpha_hit            INTEGER CHECK (alpha_hit IN (0,1)),
        invalidation_hit     INTEGER CHECK (invalidation_hit IN (0,1)),
        data_quality         TEXT NOT NULL DEFAULT 'pending' CHECK (data_quality IN ('pending','pass','warn','fail')),
        notes                TEXT,
        evaluated_at         TEXT NOT NULL,
        PRIMARY KEY (decision_id, horizon_days)
      );

      CREATE INDEX IF NOT EXISTS idx_paper_agent_outcomes_horizon
        ON paper_agent_outcomes(horizon_days, alpha_hit);
    `);
    await tx.commit();
  } catch (err) {
    try { await tx.rollback(); } catch { /* 已失效的事务 */ }
    throw err;
  }
}

/** v21：两融日汇总。交易所 T-1 数据，金额统一为亿元；比例字段为百分数（2.4 = 2.4%）。 */
async function migrationMarginOverview(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS margin_overview (
      trade_date         TEXT PRIMARY KEY,
      financing_balance  REAL NOT NULL,
      securities_balance REAL NOT NULL,
      total_balance      REAL NOT NULL,
      financing_buy      REAL NOT NULL,
      circulating_mv     REAL,
      financing_pct      REAL,
      source_id          TEXT NOT NULL,
      is_demo            INTEGER NOT NULL DEFAULT 0,
      fetched_at         TEXT NOT NULL,
      created_at         TEXT NOT NULL
    );
  `);
}

/** v22：待深分部分索引。getNeedsDeepAnalysis 与深分游标自愈都按
 * signal_score≥3 AND deep_analysis IS NULL 过滤；普通 news_id 索引需逐行回表判定，
 * 游标复位时会放大成全窗口扫描。部分索引只收录待处理行，空转读取接近 0。 */
async function migrationAnalysisDeepPendingIndex(db) {
  try {
    await db.execute({
      sql: `CREATE INDEX IF NOT EXISTS idx_analysis_deep_pending
            ON analysis_result(news_id)
            WHERE signal_score >= 3 AND deep_analysis IS NULL`,
      args: [],
    });
  } catch { /* 并发实例已先建索引 */ }
}

/**
 * v23：模拟盘支持场内基金。paper_symbol_meta 的 board CHECK 不能原地扩展，
 * 老库必须重建表；新库的 v19 建表已含基金板别，按建表 SQL 判断后跳过。
 */
async function migrationPaperFundTrading(db) {
  const metaSql = await db.execute({
    sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'paper_symbol_meta'",
    args: [],
  });
  const tableSql = String(metaSql.rows[0]?.sql || '');
  if (tableSql && !tableSql.includes("'fund_sh'")) {
    const tx = await db.transaction('write');
    try {
      await tx.executeMultiple(`
        DROP TABLE IF EXISTS paper_symbol_meta_v23;
        CREATE TABLE paper_symbol_meta_v23 (
          symbol_code      TEXT NOT NULL,
          valid_from       TEXT NOT NULL,
          valid_to         TEXT,
          name             TEXT NOT NULL,
          exchange         TEXT NOT NULL,
          board            TEXT NOT NULL CHECK (board IN ('main_sh','main_sz','star','chinext','bse','fund_sh','fund_sz')),
          industry_code    TEXT,
          industry_name    TEXT,
          is_st            INTEGER NOT NULL DEFAULT 0 CHECK (is_st IN (0,1)),
          lot_size         INTEGER NOT NULL CHECK (lot_size > 0),
          limit_pct_bp     INTEGER CHECK (limit_pct_bp IS NULL OR limit_pct_bp > 0),
          no_price_limit   INTEGER NOT NULL DEFAULT 0 CHECK (no_price_limit IN (0,1)),
          listed_at        TEXT,
          delisted_at      TEXT,
          source_id        TEXT NOT NULL,
          meta_hash        TEXT NOT NULL,
          PRIMARY KEY (symbol_code, valid_from)
        );
        INSERT INTO paper_symbol_meta_v23
          (symbol_code, valid_from, valid_to, name, exchange, board, industry_code, industry_name,
           is_st, lot_size, limit_pct_bp, no_price_limit, listed_at, delisted_at, source_id, meta_hash)
          SELECT symbol_code, valid_from, valid_to, name, exchange, board, industry_code, industry_name,
           is_st, lot_size, limit_pct_bp, no_price_limit, listed_at, delisted_at, source_id, meta_hash
          FROM paper_symbol_meta;
        DROP TABLE paper_symbol_meta;
        ALTER TABLE paper_symbol_meta_v23 RENAME TO paper_symbol_meta;
      `);
      await tx.commit();
    } catch (err) {
      try { await tx.rollback() } catch { /* tx already closed */ }
      throw err;
    }
  }
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS fund_basics (
      code        TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      fund_type   TEXT,
      invest_type TEXT,
      market      TEXT,
      benchmark   TEXT,
      list_date   TEXT,
      delist_date TEXT,
      source_id   TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );
  `);
}

/** 表是否存在：迁移需兼容 PRAGMA 时代跳过了 v1 的库。 */
async function tableExists(db, table: string): Promise<boolean> {
  const r = await db.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
    args: [table],
  });
  return r.rows.length > 0;
}

/** 幂等补列：v11/v12 用于既有表升级。 */
async function addColumnIfMissing(db, table: string, column: string, ddl: string) {
  const cols = await db.execute({ sql: `PRAGMA table_info(${table})`, args: [] });
  if (!cols.rows.some((c) => c.name === column)) {
    try {
      await db.execute({ sql: `ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`, args: [] });
    } catch { /* 并发实例已先补列 */ }
  }
}

async function migrate(db) {
  // 版本记录表(迁移机制自身的表;PRAGMA 写在 Turso 被拒,统一用表记录)
  await db.execute({
    sql: "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))",
    args: [],
  });
  // 起点取 PRAGMA 与版本表较大者:本地老库 PRAGMA 仍存 1-3(可直接跳到缺失版本),
  // Turso 库 PRAGMA 恒 0(读也是每冷启动实例一趟往返)→ 直接跳过读取,从表记录起步
  let pragmaVersion = 0;
  if (!isTursoConfig()) {
    try {
      const r = await db.execute({ sql: 'PRAGMA user_version', args: [] });
      pragmaVersion = Number(r.rows[0]?.user_version || 0);
    } catch (err) {
      // 本地文件读 PRAGMA 不应失败;真失败时不能静默——降级按 0 并留痕可排查
      console.warn('[db] PRAGMA user_version 读取失败,按 0 处理:', (err as Error).message);
    }
  }
  let tableVersion = 0;
  const vRows = await db.execute({
    sql: 'SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations',
    args: [],
  });
  tableVersion = Number(vRows.rows[0]?.v || 0);
  // 老库(旧 PRAGMA 机制)首次升级:把 1..PRAGMA 回填进版本表,此后单一记录源,
  // 避免"表只记 {4}、PRAGMA 3 永不推进"的双轨错位
  if (pragmaVersion > tableVersion) {
    for (let v = tableVersion + 1; v <= pragmaVersion; v++) {
      await db.execute({
        sql: 'INSERT OR REPLACE INTO schema_migrations (version) VALUES (?)',
        args: [v],
      });
    }
    tableVersion = pragmaVersion;
  }
  const latest = MIGRATIONS[MIGRATIONS.length - 1].version;
  if (tableVersion >= latest) return;
  for (const m of MIGRATIONS) {
    if (m.version <= tableVersion) continue;
    await m.up(db);
    await db.execute({
      sql: 'INSERT OR REPLACE INTO schema_migrations (version) VALUES (?)',
      args: [m.version],
    });
    console.log(`[db] schema migration v${m.version} (${m.name}) applied`);
  }
}

/** v1：基线表结构（全部 CREATE TABLE IF NOT EXISTS + 索引；建表语句含 docurl 列定义，
 *  老库已存在的表由 IF NOT EXISTS 跳过，缺列由 v2 补）。 */
async function baselineSchema(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS news_archive (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      source        TEXT    NOT NULL,
      source_id     TEXT    NOT NULL,
      title         TEXT,
      content       TEXT    NOT NULL,
      published_at  TEXT    NOT NULL,
      fetched_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      docurl        TEXT,             -- 原文链接（新浪 feed 提供）
      UNIQUE(source, source_id)
    );

    CREATE INDEX IF NOT EXISTS idx_news_published ON news_archive(published_at);
    CREATE INDEX IF NOT EXISTS idx_news_source    ON news_archive(source);

    CREATE TABLE IF NOT EXISTS analysis_result (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      news_id       INTEGER NOT NULL UNIQUE REFERENCES news_archive(id),
      signal_score  INTEGER NOT NULL CHECK(signal_score BETWEEN 1 AND 5),
      category      TEXT    NOT NULL,
      impact_level  TEXT    NOT NULL CHECK(impact_level IN ('critical','significant','moderate','minor','noise')),
      industries    TEXT,
      companies     TEXT,
      sentiment     TEXT    NOT NULL CHECK(sentiment IN ('positive','negative','neutral','mixed')),
      summary       TEXT    NOT NULL,
      deep_analysis TEXT,
      tags          TEXT,
      related_ids   TEXT,
      event_thread_id TEXT,
      analyzed_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_analysis_score    ON analysis_result(signal_score);
    CREATE INDEX IF NOT EXISTS idx_analysis_category ON analysis_result(category);
    CREATE INDEX IF NOT EXISTS idx_analysis_news     ON analysis_result(news_id);

    CREATE TABLE IF NOT EXISTS event_threads (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      title         TEXT    NOT NULL,
      news_ids      TEXT    NOT NULL,  -- JSON: [analysis_id, ...]
      narrative     TEXT    NOT NULL,
      stage         TEXT    NOT NULL,  -- early|brewing|spreading|priced_in
      confidence    TEXT    NOT NULL,  -- high|medium
      industries    TEXT,              -- JSON: ["industry", ...]
      watch_points  TEXT,              -- JSON: ["point", ...]
      dedup_key     TEXT,              -- 幂等键：规范化 title（v3 迁移）
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_threads_created ON event_threads(created_at);

    CREATE TABLE IF NOT EXISTS market_data (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      code        TEXT    NOT NULL,
      name        TEXT    NOT NULL,
      type        TEXT    NOT NULL CHECK(type IN ('industry','index')),
      trade_date  TEXT    NOT NULL,
      close       REAL,
      change_pct  REAL,
      volume      REAL,
      UNIQUE(code, trade_date)
    );
    CREATE INDEX IF NOT EXISTS idx_market_date ON market_data(trade_date);

    CREATE TABLE IF NOT EXISTS backtest_result (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      signal_date   TEXT NOT NULL,
      industry      TEXT NOT NULL,
      signal_score  INTEGER NOT NULL,
      signal_count  INTEGER NOT NULL,
      direction     TEXT,
      day_1_return  REAL,
      day_3_return  REAL,
      day_7_return  REAL,
      calculated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(signal_date, industry)
    );

    -- 领域事件日志（append-only，spec §10.2 原则2"模型可见即记录"）
    CREATE TABLE IF NOT EXISTS event_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT    NOT NULL,
      entity_id  INTEGER,
      payload    TEXT,
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_event_type    ON event_log(event_type);
    -- 事件日志只按 id 倒序读取，created_at/entity_id 索引徒增写入开销（C11）
    DROP INDEX IF EXISTS idx_event_created;
    DROP INDEX IF EXISTS idx_event_entity;

    -- 数据管线任务状态机（P1.1）：每次 cron 调用的生命周期
    CREATE TABLE IF NOT EXISTS pipeline_run (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      job_name        TEXT    NOT NULL,  -- fetch | analyze | deep-analyze | event-threads | fetch-market
      batch_id        TEXT    NOT NULL,  -- 调用方批次标识（QStash 消息 ID 或小时时间窗）
      retry_count     INTEGER NOT NULL DEFAULT 0,
      status          TEXT    NOT NULL,  -- running | success | failed
      items_processed INTEGER,
      error           TEXT,
      started_at      TEXT    NOT NULL,  -- ISO 格式（与 news_archive.published_at 一致）
      finished_at     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pipeline_job_time ON pipeline_run(job_name, started_at);

    -- 批处理游标（P1.3）：记录各 job 已处理到的最大 news_id，支持增量续跑
    CREATE TABLE IF NOT EXISTS pipeline_cursor (
      job_name     TEXT PRIMARY KEY,  -- analyze | deep-analyze
      last_news_id INTEGER NOT NULL DEFAULT 0,
      updated_at   TEXT NOT NULL
    );

    -- 研究 Agent 会话（spec §10.3 阶段 B，Session Note 式持久记忆）
    CREATE TABLE IF NOT EXISTS agent_session (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      title           TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
      root_message_id INTEGER           -- 可见分支的起点（压缩后为摘要消息）
    );
    CREATE TABLE IF NOT EXISTS agent_message (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id        INTEGER NOT NULL REFERENCES agent_session(id),
      role              TEXT    NOT NULL,   -- user | assistant | system(摘要)
      content           TEXT    NOT NULL,
      meta              TEXT,               -- JSON: {toolCall, toolResult}
      parent_id         INTEGER,            -- 分叉树父节点；NULL = 根
      selected_child_id INTEGER,            -- 当前选中的子分支
      created_at        TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_msg_session ON agent_message(session_id, id);
    CREATE INDEX IF NOT EXISTS idx_msg_parent ON agent_message(session_id, parent_id);

    -- 会话分享（公开只读链接）：token 即访问凭据，无需鉴权
    CREATE TABLE IF NOT EXISTS agent_share (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      token      TEXT    NOT NULL UNIQUE,
      session_id INTEGER NOT NULL REFERENCES agent_session(id),
      created_at TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_share_session ON agent_share(session_id);

    -- 登录账号（单账号）与会话、运行设置（运行时覆盖环境变量）
    CREATE TABLE IF NOT EXISTS app_account (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT    NOT NULL UNIQUE,
      password_hash TEXT    NOT NULL,
      salt          TEXT    NOT NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS app_session (
      token      TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

/** v2：老库补 docurl 列（新库 v1 建表已含；列已存在时静默跳过）。
 * 并发冷启动时多实例同时补列,后到者会撞 duplicate column name——与 v3 一样
 * try/catch 兜住(SQLite 无 ADD COLUMN IF NOT EXISTS)。 */
async function migrationAddDocurl(db) {
  const cols = await db.execute({ sql: 'PRAGMA table_info(news_archive)', args: [] });
  if (!cols.rows.some((c) => c.name === 'docurl')) {
    try {
      await db.execute({ sql: 'ALTER TABLE news_archive ADD COLUMN docurl TEXT', args: [] });
    } catch { /* 并发实例已先补列 */ }
  }
}

/** v3：event_threads 补 dedup_key 幂等键（P1.2）+ 历史去重 + 回填 + 唯一索引。
 * 每步独立幂等：列已存在/表不存在/唯一索引已建时静默跳过，老库重跑安全——
 * 不设 early-return：列已存在时仍继续去重/回填（中断后从断点续跑，断点续跑契约）。
 * 注：libsql 字符串形式 execute 在本地 file: 库上会 native panic，统一用单对象形式。 */
async function migrationThreadDedup(db) {
  const cols = await db.execute({ sql: 'PRAGMA table_info(event_threads)', args: [] });
  if (!cols.rows.some((c) => c.name === 'dedup_key')) {
    try {
      await db.execute({ sql: 'ALTER TABLE event_threads ADD COLUMN dedup_key TEXT', args: [] });
    } catch { /* column already exists */ }
  }
  // 合并历史重复：同规范化标题只保留最新一行（首次迁移时执行一次）
  try {
    await db.execute({
      sql: `
        DELETE FROM event_threads
        WHERE id NOT IN (SELECT MAX(id) FROM event_threads GROUP BY lower(trim(title)))
      `,
      args: [],
    });
  } catch { /* dedup_key 列尚未存在 */ }
  // 回填幂等键（对历史行；新行由 saveEventThreads 写入）
  try {
    await db.execute({
      sql: 'UPDATE event_threads SET dedup_key = lower(trim(title)) WHERE dedup_key IS NULL',
      args: [],
    });
  } catch { /* dedup_key 列尚未存在 */ }
  try {
    await db.execute({ sql: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_dedup ON event_threads(dedup_key)', args: [] });
  } catch { /* dedup_key 列尚未存在 */ }
}

/** v4：app_session 加 user_id（会话按用户关联,后续可单独吊销某账号会话）。
 * 已发布的迁移不可改(v1 建表保持原样),新库同样走 v1+v4 得到一致结构。
 * 旧行 user_id 为 NULL → JOIN 匹配不到 → 旧明文 token 会话自然失效(单账号,重登一次即可);
 * 死行由 getSessionUser 的过期清理按 user_id IS NULL 慢慢清除(见 auth.ts)。
 * SQLite 的 ADD COLUMN 不带 REFERENCES 子句(默认 NULL,合法)。
 * 并发冷启动时后到的 ALTER 会撞 duplicate column name——与 v3 一样 try/catch 兜住。 */
async function migrationSessionUserId(db) {
  const cols = await db.execute({ sql: 'PRAGMA table_info(app_session)', args: [] });
  if (!cols.rows.some((c) => c.name === 'user_id')) {
    try {
      await db.execute({ sql: 'ALTER TABLE app_session ADD COLUMN user_id INTEGER', args: [] });
    } catch { /* 并发实例已先补列 */ }
  }
}

function rowId(value) {
  if (value == null) return null;
  return typeof value === 'bigint' ? Number(value) : value;
}

// --- News CRUD ---

/** Insert a news item. Returns the row id, or null if already exists (duplicate). */
export async function insertNews({ source, source_id, title, content, published_at, docurl = null }) {
  const db = await getDb();
  const result = await db.execute({
    sql: `
      INSERT OR IGNORE INTO news_archive (source, source_id, title, content, published_at, docurl)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    args: [source, source_id, title ?? null, content, published_at, docurl],
  });
  if (result.rowsAffected === 0) return null;
  clearNewsListCache();
  return rowId(result.lastInsertRowid);
}

/** Batch insert news items. Returns count of newly inserted rows. */
export async function insertNewsBatch(items) {
  if (!items || items.length === 0) return 0;
  const db = await getDb();
  let inserted = 0;
  // Build multi-value INSERT; SQLite supports up to ~500 params per statement
  for (let i = 0; i < items.length; i += 50) {
    const batch = items.slice(i, i + 50);
    const values = batch.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
    const args = batch.flatMap(item => [
      item.source, item.source_id, item.title ?? null, item.content, item.published_at, item.docurl ?? null,
    ]);
    try {
      const result = await db.execute({
        sql: `INSERT OR IGNORE INTO news_archive (source, source_id, title, content, published_at, docurl) VALUES ${values}`,
        args,
      });
      inserted += result.rowsAffected || 0;
    } catch (err) {
      console.error('[db] Batch insert error:', err.message);
    }
  }
  if (inserted > 0) clearNewsListCache();
  return inserted;
}

// --- 批处理游标（P1.3） ---

/** 读取游标：该 job 已处理到的最大 news_id（无记录返回 0）。 */
export async function getPipelineCursor(jobName) {
  const db = await getDb();
  const r = await db.execute({
    sql: 'SELECT last_news_id FROM pipeline_cursor WHERE job_name = ?',
    args: [jobName],
  });
  return Number(r.rows[0]?.last_news_id || 0);
}

/** 推进游标（单调递增；ON CONFLICT 幂等）。 */
export async function setPipelineCursor(jobName, lastNewsId) {
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO pipeline_cursor (job_name, last_news_id, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(job_name) DO UPDATE SET
            last_news_id = excluded.last_news_id,
            updated_at = excluded.updated_at`,
    args: [jobName, lastNewsId, new Date().toISOString()],
  });
}

/** 待分析/待深分集合的公共时间窗（与 getUnanalyzedNews 一致）。 */
const PENDING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 游标自愈：游标之前的未处理条目（失败/跳过残留）超过阈值时重置游标回 0。
 * 滞留指标必须按 job 实际处理的对象统计——deep-analyze 若用「未分析新闻」计数，
 * 永久积压会把游标每轮顶回 0、再从 0 全量扫；改为待深分信号后命中部分索引，
 * LIMIT threshold+1 仅判断是否超阈值，不再数完整积压。
 */
export async function resetStuckCursor(jobName, cursor, threshold = 20) {
  if (cursor <= 0) return cursor;
  const db = await getDb();
  const since = new Date(Date.now() - PENDING_WINDOW_MS).toISOString();
  const sql = jobName === 'deep-analyze'
    ? `SELECT 1
       FROM analysis_result a
       JOIN news_archive n ON n.id = a.news_id
       WHERE a.signal_score >= 3 AND a.deep_analysis IS NULL
         AND a.news_id <= ? AND n.published_at >= ?
       LIMIT ?`
    : `SELECT 1
       FROM news_archive n
       LEFT JOIN analysis_result a ON a.news_id = n.id
       WHERE a.id IS NULL AND n.id <= ? AND n.published_at >= ?
       LIMIT ?`;
  const r = await db.execute({ sql, args: [cursor, since, threshold + 1] });
  if (r.rows.length > threshold) {
    console.warn(`[cursor] ${jobName}: >${threshold} items stuck before cursor ${cursor}, resetting to 0`);
    await setPipelineCursor(jobName, 0);
    return 0;
  }
  return cursor;
}

/**
 * Get analyzed news (signal ≥ 3) without deep analysis for Step 2 processing.
 * analysis_result 驱动并按 news_id 排序，命中部分索引 idx_analysis_deep_pending；
 * 30 天窗口避免首次部署把历史积压整体翻出来，游标复位时也不会扫 news 全表。
 */
export async function getNeedsDeepAnalysis(limit = 30, afterId = 0) {
  const db = await getDb();
  const since = new Date(Date.now() - PENDING_WINDOW_MS).toISOString();
  const result = await db.execute({
    sql: `
      SELECT n.*, a.signal_score, a.category, a.industries, a.companies, a.summary
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      WHERE a.signal_score >= 3 AND a.deep_analysis IS NULL
        AND a.news_id > ? AND n.published_at >= ?
      ORDER BY a.news_id ASC
      LIMIT ?
    `,
    args: [afterId, since, limit],
  });
  return result.rows;
}

/**
 * Get high-signal news (≥3) from the past N hours for event thread detection.
 * 传 asOf 时把窗口锚定到该时点并排除之后发布的新闻（前视审计用）。
 */
export async function getHighSignalNews(hoursBack = 24, limit = 100, asOf?: string | Date | null) {
  const db = await getDb();
  const parsed = asOf ? new Date(asOf) : null;
  const endMs = parsed && Number.isFinite(parsed.getTime()) ? parsed.getTime() : Date.now();
  const since = new Date(endMs - hoursBack * 60 * 60 * 1000).toISOString();
  const until = new Date(endMs).toISOString();
  const result = await db.execute({
    sql: `
      SELECT n.*, a.id as analysis_id, a.signal_score, a.category, a.industries, a.companies,
             a.sentiment, a.summary, a.deep_analysis, a.tags
      FROM news_archive n
      JOIN analysis_result a ON a.news_id = n.id
      WHERE a.signal_score >= 3 AND n.published_at >= ? AND n.published_at <= ?
      ORDER BY n.published_at DESC
      LIMIT ?
    `,
    args: [since, until, limit],
  });
  return result.rows;
}

/** Batch update deep analysis results for Phase 2 Step 2. */
export async function updateDeepAnalysis(newsId, { industries, companies, tags, deepAnalysis }) {
  const db = await getDb();
  return db.execute({
    sql: `UPDATE analysis_result SET industries = ?, companies = ?, tags = ?, deep_analysis = ? WHERE news_id = ?`,
    args: [
      industries ? JSON.stringify(industries) : null,
      companies ? JSON.stringify(companies) : null,
      tags ? JSON.stringify(tags) : null,
      deepAnalysis || null,
      newsId,
    ],
  });
}

/** Get news items that haven't been analyzed yet, newest published_at first.
 * 按发布时间倒序：新新闻优先分析，避免历史积压（FIFO by id）饿死新数据
 * （抓取量远大于分析吞吐时，id 升序会让新新闻永远排在积压之后）。
 * 仅取最近 30 天（回测窗口上限），更旧的积压视为过期跳过。
 * LEFT JOIN 已保证幂等，游标参数保留仅为兼容调用方。 */
export async function getUnanalyzedNews(limit = 50, afterId = 0) {
  const db = await getDb();
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const result = await db.execute({
    sql: `
      SELECT n.* FROM news_archive n
      LEFT JOIN analysis_result a ON a.news_id = n.id
      WHERE a.id IS NULL AND n.published_at >= ?
      ORDER BY n.published_at DESC
      LIMIT ?
    `,
    args: [since, limit],
  });
  return result.rows;
}

/**
 * Archived news for the home timeline.
 * @param {{ daysBack?: number, limit?: number }} opts
 */
export async function getArchivedNews({ daysBack = 7, limit = 500 } = {}) {
  const db = await getDb();
  const safeDays = Number.isFinite(daysBack) && daysBack > 0 ? daysBack : 7;
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 2000) : 500;
  const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000).toISOString();
  const result = await db.execute({
    sql: `
      SELECT id, source, source_id, title, content, published_at, docurl
      FROM news_archive
      WHERE published_at >= ?
      ORDER BY published_at DESC
      LIMIT ?
    `,
    args: [since, safeLimit],
  });
  return result.rows;
}

/** Get list of distinct dates with news in the past N days(走 idx_news_published 范围)。 */
export async function getAvailableDates(daysBack = 7) {
  return cachedRead(readCacheKey(['availDates', daysBack]), READ_CACHE_TTL.newsList, async () => {
    const db = await getDb();
    const since = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000).toISOString();
    const result = await db.execute({
      sql: `SELECT DISTINCT DATE(published_at) as date FROM news_archive
            WHERE published_at >= ?
            ORDER BY date DESC`,
      args: [since],
    });
    return result.rows.map(r => r.date);
  });
}

/** 校验 YYYY-MM-DD 并返回 UTC 半开区间 [start,next)；非法日期返回 null。 */
function parseUtcDay(date: string): { start: string; next: string } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const start = new Date(`${date}T00:00:00Z`);
  // 往返校验(如 2026-02-30 会被 Date 滚动到 3 月):非法日期按空结果处理
  if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== date) return null;
  return {
    start: date,
    next: new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  };
}

/** Get news for a specific date(UTC, YYYY-MM-DD)。
 * 默认不设 LIMIT：本地库是当日快讯的唯一来源，列表要展示全天内容（桌面端用户要求）。
 * 需要分页时显式传 limit。范围条件走 idx_news_published——原 DATE(published_at)=?
 * 使索引失效,首页 ISR 每 5 分钟再生成都全表扫描,行读随数据量线性增长(Turso 免费额度下
 * reads 最先吃紧)。日期串是任意同日时间串的严格前缀,对 ISO-T/空格两种存储格式均与
 * DATE() 等价。 */
export async function getNewsByDate(date: string, limit?: number) {
  const day = parseUtcDay(date);
  if (!day) return [];
  return cachedRead(readCacheKey(['newsByDate', date, limit ?? 'all']), READ_CACHE_TTL.newsList, async () => {
    const db = await getDb();
    const result = await db.execute({
      sql: `SELECT id, source, source_id, title, content, published_at
            FROM news_archive
            WHERE published_at >= ? AND published_at < ?
            ORDER BY published_at DESC${limit == null ? '' : ' LIMIT ?'}`,
      args: limit == null ? [day.start, day.next] : [day.start, day.next, limit],
    });
    return result.rows;
  });
}

/** 新闻写入后失效列表缓存(仅前缀清,不影响分析聚合等其他缓存)。 */
function clearNewsListCache(): void {
  clearReadCache('newsByDate|');
  clearReadCache('availDates|');
}

// --- Analysis CRUD ---

/** Insert an analysis result. */
export async function insertAnalysis({
  news_id, signal_score, category, impact_level, industries, companies,
  sentiment, summary, deep_analysis, tags,
}) {
  const db = await getDb();
  return db.execute({
    sql: `
      INSERT INTO analysis_result (news_id, signal_score, category, impact_level, industries, companies, sentiment, summary, deep_analysis, tags)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(news_id) DO UPDATE SET
        signal_score = excluded.signal_score,
        category = excluded.category,
        impact_level = excluded.impact_level,
        industries = excluded.industries,
        companies = excluded.companies,
        sentiment = excluded.sentiment,
        summary = excluded.summary,
        deep_analysis = excluded.deep_analysis,
        tags = excluded.tags,
        analyzed_at = datetime('now')
    `,
    args: [
      news_id,
      signal_score,
      category,
      impact_level,
      industries ? JSON.stringify(industries) : null,
      companies ? JSON.stringify(companies) : null,
      sentiment,
      summary,
      deep_analysis || null,
      tags ? JSON.stringify(tags) : null,
    ],
  });
  clearReadCache();
}
/**
 * 关注行业过滤片段(analysis_result 别名 a;industries 为 JSON 数组文本)。
 * industries 为空/未传时不加条件;json_each 仅对合法 JSON 生效(入库值均 JSON.stringify,安全)。
 */
function industryFilterClause(industries: string[] | null | undefined): { clause: string; args: string[] } {
  if (!industries || industries.length === 0) return { clause: '', args: [] };
  const placeholders = industries.map(() => '?').join(', ');
  return {
    clause: ` AND EXISTS (SELECT 1 FROM json_each(a.industries) AS je WHERE je.value IN (${placeholders}))`,
    args: industries,
  };
}

/** published_at → unix 秒（兼容 ISO 与 SQLite datetime 格式） */
function publishedAtUnixSql(col = 'n.published_at'): string {
  return `cast(strftime('%s', replace(replace(${col}, 'T', ' '), 'Z', '')) as integer)`;
}

/** json_each 行业值 IN 过滤（热力图/趋势 SQL 聚合用） */
function industryValueFilterClause(
  industries: string[] | null | undefined,
  jeAlias = 'je',
): { clause: string; args: string[] } {
  if (!industries || industries.length === 0) return { clause: '', args: [] };
  const placeholders = industries.map(() => '?').join(', ');
  return { clause: ` AND ${jeAlias}.value IN (${placeholders})`, args: industries };
}

function trendBucketConfig(hoursBack: number): { bucketHours: number; labelFn: (dt: Date) => string } {
  if (hoursBack <= 48) {
    return {
      bucketHours: 2,
      labelFn: (dt) => dt.toISOString().slice(11, 16),
    };
  }
  if (hoursBack <= 168) {
    return {
      bucketHours: 6,
      labelFn: (dt) => {
        const d = dt.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
        return `${d} ${dt.toISOString().slice(11, 16)}`;
      },
    };
  }
  if (hoursBack <= 720) {
    return {
      bucketHours: 24,
      labelFn: (dt) => dt.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }),
    };
  }
  return {
    bucketHours: 72,
    labelFn: (dt) => dt.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }),
  };
}

/** 同步 event_thread_signal（saveEventThreads 写侧维护），按线程 id 关联。 */
async function syncEventThreadSignals(db, threadId: number, newsIds: unknown[]) {
  if (!threadId) return;
  await db.execute({
    sql: 'DELETE FROM event_thread_signal WHERE thread_id = ?',
    args: [threadId],
  });
  // 复用新闻 id 规范化（数组或 JSON 串都吃，去重非正整数）
  const ids = [...threadNewsIds(newsIds)];
  if (ids.length === 0) return;
  const idPlaceholders = ids.map(() => '?').join(', ');
  const existing = await db.execute({
    sql: `SELECT id FROM analysis_result WHERE id IN (${idPlaceholders})`,
    args: ids,
  });
  const validIds = existing.rows.map((r) => Number(r.id));
  if (validIds.length === 0) return;
  const placeholders = validIds.map(() => '(?, ?)').join(', ');
  await db.execute({
    sql: `INSERT OR IGNORE INTO event_thread_signal (thread_id, signal_id) VALUES ${placeholders}`,
    args: validIds.flatMap((sid) => [threadId, sid]),
  });
}

const ANALYZED_NEWS_COLUMNS = `
  n.*, a.id as analysis_id, a.signal_score, a.category, a.impact_level, a.industries, a.companies,
  a.sentiment, a.summary, a.deep_analysis, a.tags, a.analyzed_at
`;

export async function getAnalyzedNews({
  minScore = 1,
  limit = 50,
  hoursBack = 24,
  cursor = 0,
  industries = null,
}: {
  minScore?: number;
  limit?: number;
  hoursBack?: number;
  cursor?: number;
  industries?: string[] | null;
} = {}) {
  const effectiveCursor = cursor || 9999999;
  const isFirstPage = effectiveCursor >= 9999999;

  const load = async () => {
  const db = await getDb();
  const safeHours = Number.isFinite(hoursBack) && hoursBack > 0 ? hoursBack : 24;
  const safeMin = Number.isFinite(minScore) ? Math.min(5, Math.max(1, minScore)) : 1;
  const since = new Date(Date.now() - safeHours * 60 * 60 * 1000).toISOString();
  const indFilter = industryFilterClause(industries);
  const result = await db.execute({
    sql: `
      SELECT ${ANALYZED_NEWS_COLUMNS}
      FROM news_archive n
      JOIN analysis_result a ON a.news_id = n.id
      WHERE a.signal_score >= ?
        AND n.published_at >= ?
        AND a.id < ?${indFilter.clause}
      ORDER BY a.id DESC
      LIMIT ?
    `,
    args: [safeMin, since, effectiveCursor, ...indFilter.args, limit],
  });
  return result.rows;
  };

  if (!isFirstPage) return load();
  return cachedRead(
    industryCacheKey('analyzedNews', hoursBack, industries, `${minScore}:${limit}`),
    READ_CACHE_TTL.analysisAgg,
    load,
  );
}

/** 定位目标单独取回，不进列表缓存：既不计入分页，也不会为每个 id 复制整页缓存。 */
export async function getAnalyzedNewsFocus(focusSignalId: number | null | undefined) {
  const safeId = Number(focusSignalId);
  if (!Number.isFinite(safeId) || safeId <= 0) return null;
  const db = await getDb();
  const result = await db.execute({
    sql: `
      SELECT ${ANALYZED_NEWS_COLUMNS}
      FROM news_archive n
      JOIN analysis_result a ON a.news_id = n.id
      WHERE a.id = ?
    `,
    args: [Math.trunc(safeId)],
  });
  return result.rows[0] ?? null;
}

/** Get overview stats for the analysis panel. */
export async function getAnalysisStats(hoursBack = 24) {
  return cachedRead(
    readCacheKey(['analysisStats', hoursBack]),
    READ_CACHE_TTL.analysisAgg,
    async () => {
  const db = await getDb();
  const safeHours = Number.isFinite(hoursBack) && hoursBack > 0 ? hoursBack : 24;
  const since = new Date(Date.now() - safeHours * 60 * 60 * 1000).toISOString();
  const result = await db.execute({
    sql: `
      SELECT
        COUNT(*) as total_signals,
        COALESCE(MAX(signal_score), 0) as max_score,
        COALESCE(SUM(CASE WHEN signal_score = 5 THEN 1 ELSE 0 END), 0) as critical_count,
        COALESCE(SUM(CASE WHEN signal_score = 4 THEN 1 ELSE 0 END), 0) as significant_count
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      WHERE n.published_at >= ?
    `,
    args: [since],
  });
  return result.rows[0] || {
    total_signals: 0,
    max_score: 0,
    critical_count: 0,
    significant_count: 0,
  };
    },
  );
}

/** Aggregate DB counts for the admin/stats endpoint.
 * 4 条全表 COUNT/GROUP BY,行读 ≈ 2N+2A——短缓存挡住反复调用的重复全扫。 */
export async function getDbCounts() {
  return cachedRead(readCacheKey(['dbCounts']), READ_CACHE_TTL.eventMetrics, async () => {
    const db = await getDb();
    const [totalNews, analyzedNews, bySource, byScore] = await Promise.all([
      db.execute({ sql: 'SELECT COUNT(*) as c FROM news_archive', args: [] }),
      db.execute({ sql: 'SELECT COUNT(*) as c FROM analysis_result', args: [] }),
      db.execute({ sql: 'SELECT source, COUNT(*) as c FROM news_archive GROUP BY source', args: [] }),
      db.execute({ sql: 'SELECT signal_score, COUNT(*) as c FROM analysis_result GROUP BY signal_score ORDER BY signal_score DESC', args: [] }),
    ]);
    return {
      total_news: totalNews.rows[0]?.c ?? 0,
      analyzed_news: analyzedNews.rows[0]?.c ?? 0,
      by_source: bySource.rows,
      by_score: byScore.rows,
    };
  });
}

function industryCacheKey(name: string, hoursBack: number, industries: string[] | null, extra = ''): string {
  return readCacheKey([name, hoursBack, ...(industries || []).slice().sort(), extra]);
}

/** Get industry-level aggregated signal strength for the heatmap. */
export async function getIndustryHeatmap(hoursBack = 24, industries: string[] | null = null) {
  return cachedRead(
    industryCacheKey('heatmap', hoursBack, industries),
    READ_CACHE_TTL.analysisAgg,
    async () => {
  const db = await getDb();
  const safeHours = Number.isFinite(hoursBack) && hoursBack > 0 ? hoursBack : 24;
  const since = new Date(Date.now() - safeHours * 60 * 60 * 1000).toISOString();
  const indFilter = industryValueFilterClause(industries, 'je');
  const result = await db.execute({
    sql: `
      SELECT je.value AS industry,
             COUNT(*) AS signalCount,
             ROUND(AVG(a.signal_score), 1) AS avgScore,
             SUM(CASE WHEN a.sentiment = 'positive' THEN 1 ELSE 0 END) AS positive,
             SUM(CASE WHEN a.sentiment = 'negative' THEN 1 ELSE 0 END) AS negative
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      JOIN json_each(a.industries) AS je
      WHERE n.published_at >= ?
        AND a.signal_score >= 3
        AND a.industries IS NOT NULL
        AND json_valid(a.industries)${indFilter.clause}
      GROUP BY je.value
      ORDER BY signalCount DESC
    `,
    args: [since, ...indFilter.args],
  });

  return result.rows.map((r: Record<string, unknown>) => {
    const positive = Number(r.positive) || 0;
    const negative = Number(r.negative) || 0;
    return {
      industry: r.industry,
      signalCount: Number(r.signalCount) || 0,
      avgScore: Number(r.avgScore) || 0,
      positive,
      negative,
      sentiment: positive > negative ? 'positive' : negative > positive ? 'negative' : 'neutral',
    };
  });
    },
  );
}

/** 近 hoursBack 内 ≥3 分信号的情感分布（按 category × sentiment 聚合，与热力图同窗口） */
export async function getSentimentBreakdown(hoursBack = 24, industries: string[] | null = null) {
  return cachedRead(
    industryCacheKey('sentiment', hoursBack, industries),
    READ_CACHE_TTL.analysisAgg,
    async () => {
  const db = await getDb();
  const safeHours = Number.isFinite(hoursBack) && hoursBack > 0 ? hoursBack : 24;
  const since = new Date(Date.now() - safeHours * 60 * 60 * 1000).toISOString();
  const indFilter = industryFilterClause(industries);
  const result = await db.execute({
    sql: `
      SELECT a.category, a.sentiment, COUNT(*) as cnt
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      WHERE n.published_at >= ?
        AND a.signal_score >= 3${indFilter.clause}
      GROUP BY a.category, a.sentiment
    `,
    args: [since, ...indFilter.args],
  });
  return result.rows.map((r: Record<string, unknown>) => ({
    category: r.category,
    sentiment: r.sentiment,
    cnt: Number(r.cnt) || 0,
  }));
    },
  );
}

/** Get hourly trend data for top industries (signal_score >= 3). */
export async function getIndustryTrend(hoursBack = 24, industries: string[] | null = null) {
  return cachedRead(
    industryCacheKey('trend', hoursBack, industries),
    READ_CACHE_TTL.analysisAgg,
    async () => {
  const db = await getDb();
  const safeHours = Number.isFinite(hoursBack) && hoursBack > 0 ? hoursBack : 24;
  const since = new Date(Date.now() - safeHours * 60 * 60 * 1000).toISOString();
  const { bucketHours, labelFn } = trendBucketConfig(safeHours);
  const bucketSec = bucketHours * 3600;
  const ts = publishedAtUnixSql('n.published_at');
  const indFilter = industryValueFilterClause(industries, 'je');
  const result = await db.execute({
    sql: `
      SELECT ((${ts}) / ${bucketSec}) * ${bucketSec} AS bucket_unix,
             je.value AS industry,
             COUNT(*) AS cnt
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      JOIN json_each(a.industries) AS je
      WHERE n.published_at >= ?
        AND a.signal_score >= 3
        AND a.industries IS NOT NULL
        AND json_valid(a.industries)${indFilter.clause}
      GROUP BY bucket_unix, je.value
      ORDER BY bucket_unix ASC
    `,
    args: [since, ...indFilter.args],
  });

  const buckets = new Map<number, Record<string, number>>();
  for (const row of result.rows) {
    const unix = Number((row as Record<string, unknown>).bucket_unix) || 0;
    const industry = String((row as Record<string, unknown>).industry || '');
    const cnt = Number((row as Record<string, unknown>).cnt) || 0;
    if (!buckets.has(unix)) buckets.set(unix, {});
    buckets.get(unix)![industry] = cnt;
  }

  return Array.from(buckets.entries())
    .sort(([a], [b]) => a - b)
    .map(([unix, indMap]) => ({
      time: labelFn(new Date(unix * 1000)),
      ...indMap,
    }));
    },
  );
}

// --- Event Threads CRUD ---

/** news_ids 归一为去重的正整数集合（LLM 原数组或库里的 JSON 字符串）。 */
function threadNewsIds(value: unknown): Set<number> {
  const list = Array.isArray(value) ? value : tryParseJson(value);
  const ids = new Set<number>();
  for (const raw of list) {
    const id = Number(raw);
    if (Number.isFinite(id) && id > 0) ids.add(id);
  }
  return ids;
}

/**
 * 同一事件判定：共享 ≥2 条新闻且 Jaccard ≥0.5。
 * 返回匹配分数（0 = 不是同一事件）。LLM 重跑几乎不会复现同一标题（见 saveEventThreads）。
 */
function threadMatchScore(a: Set<number>, b: Set<number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const id of a) if (b.has(id)) shared++;
  if (shared < 2) return 0;
  const jaccard = shared / (a.size + b.size - shared);
  return jaccard >= 0.5 ? jaccard : 0;
}

type NewsOverlapGroup<T> = { representative: T; members: T[] };

/**
 * 按新闻重叠聚成事件组：组代表 = id 最小的一行（首条入库线索）。
 * 读侧折叠、关注行业过滤与写侧更新目标共用这一个口径。
 */
function groupByNewsOverlap<T extends { id: number; newsIds: Set<number> }>(items: T[]): Array<NewsOverlapGroup<T>> {
  const groups: Array<NewsOverlapGroup<T>> = [];
  for (const item of [...items].sort((a, b) => a.id - b.id)) {
    const group = groups.find((g) => threadMatchScore(item.newsIds, g.representative.newsIds) > 0);
    if (group) group.members.push(item);
    else groups.push({ representative: item, members: [item] });
  }
  return groups;
}

/**
 * 读侧折叠：历史遗留的近重复线索只展示组代表行（id 最小、首见标题），不改库。
 * 返回事件组（含全部成员），关注行业过滤时任一成员命中即保留整组。
 */
function groupDuplicateThreads(threads: any[]) {
  const items = threads.map((row) => ({ row, id: Number(row.id), newsIds: threadNewsIds(row.news_ids) }));
  return groupByNewsOverlap(items).map((g) => ({
    representative: g.representative.row,
    members: g.members.map((m) => m.row),
  }));
}

/** Save detected event threads, updating an existing event when only the LLM wording changed. */
export async function saveEventThreads(threads) {
  if (!Array.isArray(threads)) return;
  const db = await getDb();
  // Clean threads older than 7 days, keep recent history.
  // julianday 比较兼容存量 SQLite 格式（'YYYY-MM-DD HH:MM:SS'）与新写 ISO 格式（P1.6 写侧统一）
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  await db.execute({
    sql: 'DELETE FROM event_threads WHERE julianday(created_at) < julianday(?)',
    args: [cutoff],
  });

  // 标题是 LLM 的同义改写，不能当唯一身份：仅靠 dedup_key 会让每 6 小时的重跑
  // 追加一批「同一事件、不同措辞」的新行。载入保留窗口内的线索，按新闻集合重叠匹配。
  const existingResult = await db.execute({
    sql: 'SELECT id, title, dedup_key, news_ids FROM event_threads',
    args: [],
  });
  const existing = existingResult.rows
    .map((r) => ({
      id: Number(r.id),
      dedupKey: String(r.dedup_key || normalizeThreadTitle(String(r.title))),
      newsIds: threadNewsIds(r.news_ids),
    }))
    .sort((a, b) => a.id - b.id);

  const now = new Date().toISOString();
  for (const t of threads) {
    const newsIds = threadNewsIds(t.news_ids);
    const dedupKey = normalizeThreadTitle(t.title);
    // 落库前把模型偶尔写出的英文 slug 转回中文，读侧展示与过滤都按中文对齐
    const relatedIndustries = Array.isArray(t.related_industries)
      ? t.related_industries.map(localizeIndustrySlug)
      : [];
    const content = [
      t.narrative || '',
      t.stage || 'early',
      t.confidence || 'medium',
      JSON.stringify(relatedIndustries),
      JSON.stringify(t.key_watch_points || []),
    ];

    // 先精确标题，再新闻重叠；命中后把更新写到该事件的读侧代表（组内最小 id）。
    // 读侧只展示代表行，更新若落在被折叠的重复行上，新内容永远不可见；
    // id 稳定，代表行保留首见标题，只演进阶段与内容。
    const matched =
      existing.find((e) => e.dedupKey === dedupKey) ||
      existing.find((e) => threadMatchScore(newsIds, e.newsIds) > 0);
    const target = matched
      ? (groupByNewsOverlap(existing).find((g) => g.members.some((m) => m === matched))?.representative ?? matched)
      : null;

    let threadId: number;
    if (target) {
      await db.execute({
        sql: `UPDATE event_threads
              SET news_ids = ?, narrative = ?, stage = ?, confidence = ?, industries = ?, watch_points = ?, created_at = ?
              WHERE id = ?`,
        args: [JSON.stringify(t.news_ids || []), ...content, now, target.id],
      });
      target.newsIds = newsIds;
      threadId = target.id;
    } else {
      await db.execute({
        sql: `INSERT INTO event_threads (title, news_ids, narrative, stage, confidence, industries, watch_points, dedup_key, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(dedup_key) DO UPDATE SET
                title = excluded.title,
                news_ids = excluded.news_ids,
                narrative = excluded.narrative,
                stage = excluded.stage,
                confidence = excluded.confidence,
                industries = excluded.industries,
                watch_points = excluded.watch_points`,
        args: [t.title || '未命名事件', JSON.stringify(t.news_ids || []), ...content, dedupKey, now],
      });
      const inserted = await db.execute({
        sql: 'SELECT id FROM event_threads WHERE dedup_key = ?',
        args: [dedupKey],
      });
      threadId = Number(inserted.rows[0]?.id);
      existing.push({ id: threadId, dedupKey, newsIds });
    }
    await syncEventThreadSignals(db, threadId, t.news_ids || []);
  }
  clearReadCache();
}

/**
 * 线程标题规范化：trim + 压缩内部空白 + 小写，作为幂等键。
 * SQL 迁移的回填用 lower(trim(title)) 近似，此处应用层更严格（内部空白也压缩）。
 */
export function normalizeThreadTitle(title: string | null | undefined): string {
  return String(title || '未命名事件').replace(/\s+/g, ' ').trim().toLowerCase();
}

type FocusReason = {
  text: string;
  stance: 'positive' | 'negative' | 'neutral' | 'mixed';
  score: number;
  analysisId: number;
};

type FocusWeight = {
  bullish: number;
  bearish: number;
  mentioned: number;
  reasons: FocusReason[];
};

/**
 * 事件线索的重点个股：成员新闻抽到的公司按情绪投票，信号分越高的新闻权重越大。
 * mixed/neutral 或权重打平的公司归入「待观察」，不硬判方向。
 */
async function attachFocusStocks(db, threads: any[]): Promise<any[]> {
  const empty = { bullish: [], bearish: [], watch: [] };
  if (threads.length === 0) return [];
  const ids = [...new Set(threads.flatMap((t) => [...threadNewsIds(t.news_ids)]))];
  if (ids.length === 0) return threads.map((t) => ({ ...t, focus_stocks: empty }));

  const rows = await db.execute({
    sql: `SELECT id, sentiment, signal_score, companies, summary, deep_analysis FROM analysis_result
          WHERE id IN (${ids.map(() => '?').join(', ')})`,
    args: ids,
  });
  const byId = new Map<number, any>(rows.rows.map((r) => [Number(r.id), r]));

  const scored = threads.map((thread) => {
    const weights = new Map<string, FocusWeight>();
    for (const raw of Array.isArray(thread.news_ids) ? thread.news_ids : []) {
      const analysis = byId.get(Number(raw));
      if (!analysis) continue;
      const sentiment = String(analysis.sentiment || '') as FocusReason['stance'];
      const score = Math.max(1, Number(analysis.signal_score) || 1);
      const deep = String(analysis.deep_analysis || '').trim();
      const text = (deep || String(analysis.summary || '').trim()).replace(/\s+/g, ' ');
      for (const rawName of tryParseJson(analysis.companies)) {
        const name = String(rawName || '').trim();
        if (!name) continue;
        const weight = weights.get(name) || { bullish: 0, bearish: 0, mentioned: 0, reasons: [] };
        if (sentiment === 'positive') weight.bullish += score;
        else if (sentiment === 'negative') weight.bearish += score;
        else weight.mentioned += score;
        if (text) {
          weight.reasons.push({ text, stance: sentiment, score, analysisId: Number(analysis.id) });
        }
        weights.set(name, weight);
      }
    }

    // 只留最强依据；待观察多空打平时各留一条，说明为什么会僵持。
    const topReasons = (entries: FocusReason[], limit = 1) => {
      const seen = new Set<string>();
      return [...entries]
        .sort((a, b) => b.score - a.score || b.analysisId - a.analysisId)
        .filter((item) => {
          if (seen.has(item.text)) return false;
          seen.add(item.text);
          return true;
        })
        .slice(0, limit)
        .map(({ text, stance }) => ({ text, stance }));
    };
    const reasonsFor = (side: 'bullish' | 'bearish' | 'watch', weight: FocusWeight) => {
      if (side === 'bullish') return topReasons(weight.reasons.filter((r) => r.stance === 'positive'));
      if (side === 'bearish') return topReasons(weight.reasons.filter((r) => r.stance === 'negative'));
      if (weight.bullish > 0 && weight.bearish > 0) {
        return [
          ...topReasons(weight.reasons.filter((r) => r.stance === 'positive')),
          ...topReasons(weight.reasons.filter((r) => r.stance === 'negative')),
        ];
      }
      return topReasons(weight.reasons.filter((r) => r.stance === 'neutral' || r.stance === 'mixed'));
    };

    const rank = (side: 'bullish' | 'bearish' | 'watch') => [...weights.entries()]
      .filter(([, w]) => {
        if (side === 'bullish') return w.bullish > w.bearish;
        if (side === 'bearish') return w.bearish > w.bullish;
        return w.bullish === w.bearish;
      })
      .sort((a, b) => {
        const left = side === 'watch' ? a[1].mentioned + a[1].bullish + a[1].bearish : a[1][side];
        const right = side === 'watch' ? b[1].mentioned + b[1].bullish + b[1].bearish : b[1][side];
        return right - left;
      })
      .slice(0, 5)
      .map(([name, weight]) => ({ name, reasons: reasonsFor(side, weight) }));
    return { thread, bullish: rank('bullish'), bearish: rank('bearish'), watch: rank('watch') };
  });

  const names = [...new Set(
    scored.flatMap((s) => [...s.bullish, ...s.bearish, ...s.watch].map((stock) => stock.name)),
  )];
  const codeByName = new Map<string, string>();
  if (names.length > 0) {
    const symbols = await db.execute({
      sql: `SELECT code, name FROM symbols WHERE name IN (${names.map(() => '?').join(', ')})`,
      args: names,
    });
    for (const row of symbols.rows) codeByName.set(String(row.name), String(row.code));
  }
  const toStock = (stock: { name: string; reasons: Array<{ text: string; stance: string }> }) => ({
    name: stock.name,
    code: codeByName.get(stock.name) || null,
    reasons: stock.reasons,
  });

  return scored.map(({ thread, bullish, bearish, watch }) => ({
    ...thread,
    focus_stocks: {
      bullish: bullish.map(toStock),
      bearish: bearish.map(toStock),
      watch: watch.map(toStock),
    },
  }));
}

function parseEventThreadRow(r: any) {
  return {
    ...r,
    news_ids: tryParseJson(r.news_ids),
    industries: tryParseJson(r.industries),
    watch_points: tryParseJson(r.watch_points),
  };
}

/** Get recent event threads. limit 用于 ISR 预渲染裁剪（P1.5 构建期 DB 解耦）。 */
export async function getEventThreads(
  hoursBack = 24,
  limit = 500,
  industries: string[] | null = null,
) {
  return cachedRead(
    industryCacheKey('threads', hoursBack, industries, `limit:${limit}`),
    READ_CACHE_TTL.analysisAgg,
    async () => {
  const db = await getDb();
  const safeHours = Number.isFinite(hoursBack) ? Math.min(hoursBack, 24 * 30) : 24;
  const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 1000) : 500;
  const since = isoToSqlite(new Date(Date.now() - safeHours * 60 * 60 * 1000));
  // julianday 兼容两种时间格式（旧行 'YYYY-MM-DD HH:MM:SS'、新行 ISO 'T…Z'）；
  // 字符串比较会把边界日整体算进窗口
  const result = await db.execute({
    sql: `SELECT * FROM event_threads
          WHERE julianday(created_at) >= julianday(?)
          ORDER BY julianday(created_at) DESC
          LIMIT ?`,
    args: [since, safeLimit],
  });
  const parsed = result.rows.map(parseEventThreadRow);
  const watchedSet = new Set((industries || []).map((w) => industryDisplayName(w)));
  const groups = groupDuplicateThreads(parsed).filter((group) => {
    if (!industries || industries.length === 0) return true;
    // 代表行的行业可能来自更早的措辞；同组任一成员命中关注行业即保留整个事件
    return group.members.some((t) => {
      const inds = (t.industries as string[]) || [];
      return inds.length > 0 && inds.some((ind) => watchedSet.has(industryDisplayName(ind)));
    });
  });
  const groupByRepresentative = new Map(groups.map((g) => [Number(g.representative.id), g]));
  const visible = parsed
    .filter((t) => groupByRepresentative.has(Number(t.id)))
    .map((t) => ({
      ...t,
      // 事件全部重复行的行业并集：客户端按关注行业再过滤器时，代表行自身行业可能不含命中的那个
      group_industries: [...new Set(
        groupByRepresentative.get(Number(t.id))!.members.flatMap((m) => (m.industries as string[]) || []),
      )],
    }));
  return attachFocusStocks(db, visible);
    },
  );
}

/** 定位线索单独取回，不进列表缓存：目标可能在时间窗/关注行业之外。 */
export async function getEventThreadFocus(focusThreadId: number | null | undefined) {
  const safeId = Number(focusThreadId);
  if (!Number.isFinite(safeId) || safeId <= 0) return null;
  const db = await getDb();
  const result = await db.execute({
    sql: 'SELECT * FROM event_threads WHERE id = ?',
    args: [Math.trunc(safeId)],
  });
  if (result.rows.length === 0) return null;
  const [thread] = await attachFocusStocks(db, [parseEventThreadRow(result.rows[0])]);
  return thread ?? null;
}

/** 拉取线程关联信号；关联表为空时回退 news_ids（兼容迁移前/回填缺口） */
async function fetchThreadSignals(db, threadId: number, newsIds: unknown[]) {
  const sigResult = await db.execute({
    sql: `
      SELECT a.id, a.signal_score, a.category, a.summary, n.published_at,
             substr(n.content, 1, 200) as content, n.docurl, n.source
      FROM event_thread_signal ets
      JOIN analysis_result a ON a.id = ets.signal_id
      JOIN news_archive n ON n.id = a.news_id
      WHERE ets.thread_id = ?
      ORDER BY n.published_at ASC
    `,
    args: [threadId],
  });
  if (sigResult.rows.length > 0) {
    return sigResult.rows.map(mapThreadSignalRow);
  }
  const ids = [...threadNewsIds(newsIds)];
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  const fallback = await db.execute({
    sql: `
      SELECT a.id, a.signal_score, a.category, a.summary, n.published_at,
             substr(n.content, 1, 200) as content, n.docurl, n.source
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      WHERE a.id IN (${placeholders})
      ORDER BY n.published_at ASC
    `,
    args: ids,
  });
  return fallback.rows.map(mapThreadSignalRow);
}

function mapThreadSignalRow(r: Record<string, unknown>) {
  return {
    id: rowId(r.id),
    signal_score: r.signal_score,
    category: r.category,
    summary: r.summary,
    published_at: r.published_at,
    content: (r.content as string || ''),
    docurl: (r.docurl as string) || null,
    source: (r.source as string) || null,
  };
}

/** Get a single event thread by id, with its linked signals (news_ids → analysis rows). */
export async function getEventThreadById(id: number) {
  const db = await getDb();
  const threadResult = await db.execute({
    sql: 'SELECT * FROM event_threads WHERE id = ?',
    args: [id],
  });
  if (threadResult.rows.length === 0) return null;

  const thread = threadResult.rows[0] as Record<string, unknown>;
  const signals = await fetchThreadSignals(db, id, tryParseJson(thread.news_ids as string));

  const [detail] = await attachFocusStocks(db, [{
    id: rowId(thread.id),
    title: thread.title,
    news_ids: tryParseJson(thread.news_ids as string),
    narrative: thread.narrative,
    stage: thread.stage,
    confidence: thread.confidence,
    industries: tryParseJson(thread.industries as string),
    watch_points: tryParseJson(thread.watch_points as string),
    created_at: thread.created_at,
    signals,
  }]);
  return detail;
}

// ── Agent Session CRUD（研究 Agent 持久化） ──

/** 会话是否存在（前端缓存了已删除会话时，发消息前校验防外键错误）。
 *  传 userId 时一并校验归属；历史 NULL 行视为 legacy，对所有账号可见。 */
export async function agentSessionExists(sessionId: number, userId?: number | null): Promise<boolean> {
  const db = await getDb();
  const scoped = userId != null;
  const r = await db.execute({
    sql: `SELECT id FROM agent_session WHERE id = ?${scoped ? ' AND (user_id = ? OR user_id IS NULL)' : ''}`,
    args: scoped ? [sessionId, userId] : [sessionId],
  });
  return r.rows.length > 0;
}

/** 创建研究会话，返回 session id。 */
export async function createAgentSession(title = '新会话', userId?: number | null) {
  const db = await getDb();
  const result = await db.execute({
    sql: 'INSERT INTO agent_session (title, user_id) VALUES (?, ?)',
    args: [title, userId ?? null],
  });
  return rowId(result.lastInsertRowid);
}

/** 列出研究会话（倒序）。 */
export async function listAgentSessions(limit = 20, opts: { offset?: number; query?: string; userId?: number | null } = {}) {
  const page = await listAgentSessionsPage({ ...opts, limit });
  return page.sessions;
}

/** 会话分页搜索：标题或消息正文命中即返回。q 为空时退化为普通分页。 */
export async function listAgentSessionsPage(opts: {
  limit?: number;
  offset?: number;
  query?: string;
  userId?: number | null;
} = {}) {
  const db = await getDb();
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const query = (opts.query || '').trim();
  const match = query ? ftsMatchQuery(query) : null;
  const useFts = match != null && await hasFtsTable(db, 'messages_fts');

  const page = async (fts: boolean) => {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (opts.userId != null) {
      clauses.push('(s.user_id = ? OR s.user_id IS NULL)');
      args.push(opts.userId);
    }
    if (query) {
      clauses.push(fts
        ? `(s.title LIKE ? OR EXISTS (
             SELECT 1 FROM messages_fts
             JOIN agent_message m ON m.id = messages_fts.message_id
             WHERE messages_fts MATCH ? AND m.session_id = s.id
           ))`
        : `(s.title LIKE ? OR EXISTS (
             SELECT 1 FROM agent_message m WHERE m.session_id = s.id AND m.content LIKE ?
           ))`);
      args.push(`%${query}%`, fts ? match : `%${query}%`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const totalRes = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM agent_session s ${where}`,
      args,
    });
    const rows = await db.execute({
      sql: `SELECT s.id, s.title, s.created_at, s.updated_at
            FROM agent_session s ${where}
            ORDER BY s.updated_at DESC LIMIT ? OFFSET ?`,
      args: [...args, limit, offset],
    });
    return { sessions: rows.rows, total: Number(totalRes.rows[0]?.n || 0) };
  }

  if (useFts) {
    try {
      return await page(true);
    } catch {
      // FTS 索引异常时保持搜索可用
    }
  }
  return page(false);
}

// ── Agent 回合遥测 ──

export async function startAgentTurn(sessionId: number, model: string | null): Promise<string> {
  const db = await getDb();
  const id = crypto.randomUUID();
  await db.execute({
    sql: `INSERT INTO agent_turn (id, session_id, status, model, started_at)
          VALUES (?, ?, 'running', ?, ?)`,
    args: [id, sessionId, model ?? null, new Date().toISOString()],
  });
  return id;
}

/** 每次 LLM 调用记一条 usage；agent_turn_id 让单轮成本可归集。 */
export async function recordAgentTurnUsage(input: {
  turnId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  costMicros: number;
  latencyMs?: number | null;
}): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO llm_usage
            (id, task_id, model, prompt_tokens, completion_tokens, cost_micros, latency_ms, created_at, agent_turn_id)
          VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      crypto.randomUUID(),
      input.model,
      Math.max(0, Math.floor(input.promptTokens)),
      Math.max(0, Math.floor(input.completionTokens)),
      Math.max(0, Math.round(input.costMicros)),
      input.latencyMs ?? null,
      new Date().toISOString(),
      input.turnId,
    ],
  });
}

export async function finishAgentTurn(turnId: string, patch: {
  status: 'succeeded' | 'failed' | 'canceled';
  model?: string | null;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  costMicros?: number;
  contextTokens?: number;
  compacted?: boolean;
  toolCalls?: number;
  steps?: number;
  errorMessage?: string | null;
}): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE agent_turn SET
            status = ?, model = COALESCE(?, model),
            prompt_tokens = ?, completion_tokens = ?, cached_tokens = ?, cost_micros = ?,
            context_tokens = ?, compacted = ?, tool_calls = ?, steps = ?,
            error_message = ?, finished_at = ?
          WHERE id = ?`,
    args: [
      patch.status,
      patch.model ?? null,
      Math.max(0, Math.floor(patch.promptTokens ?? 0)),
      Math.max(0, Math.floor(patch.completionTokens ?? 0)),
      Math.max(0, Math.floor(patch.cachedTokens ?? 0)),
      Math.max(0, Math.round(patch.costMicros ?? 0)),
      Math.max(0, Math.floor(patch.contextTokens ?? 0)),
      patch.compacted ? 1 : 0,
      Math.max(0, Math.floor(patch.toolCalls ?? 0)),
      Math.max(0, Math.floor(patch.steps ?? 0)),
      patch.errorMessage ?? null,
      new Date().toISOString(),
      turnId,
    ],
  });
}

export async function setAgentTurnFeedback(
  turnId: string,
  feedback: 'up' | 'down' | null,
  note?: string | null,
): Promise<boolean> {
  const db = await getDb();
  const r = await db.execute({
    sql: 'UPDATE agent_turn SET feedback = ?, feedback_note = ? WHERE id = ?',
    args: [feedback, note ?? null, turnId],
  });
  return r.rowsAffected > 0;
}

export async function listAgentTurns(sessionId: number, limit = 50) {
  const db = await getDb();
  const res = await db.execute({
    sql: `SELECT id, status, model, prompt_tokens, completion_tokens, cached_tokens,
                 cost_micros, context_tokens, compacted, tool_calls, steps, feedback,
                 started_at, finished_at
          FROM agent_turn WHERE session_id = ? ORDER BY started_at DESC LIMIT ?`,
    args: [sessionId, limit],
  });
  return res.rows.map((row) => ({
    id: String(row.id),
    status: String(row.status),
    model: row.model ? String(row.model) : null,
    promptTokens: Number(row.prompt_tokens || 0),
    completionTokens: Number(row.completion_tokens || 0),
    cachedTokens: Number(row.cached_tokens || 0),
    costMicros: Number(row.cost_micros || 0),
    contextTokens: Number(row.context_tokens || 0),
    compacted: Number(row.compacted) === 1,
    toolCalls: Number(row.tool_calls || 0),
    steps: Number(row.steps || 0),
    feedback: row.feedback === 'up' || row.feedback === 'down' ? row.feedback : null,
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
  }));
}

/** 删除会话及其全部消息（历史对话删除）；分享链接一并失效。 */
export async function deleteAgentSession(sessionId: number) {
  const db = await getDb();
  await db.execute({
    sql: 'DELETE FROM agent_message WHERE session_id = ?',
    args: [sessionId],
  });
  await db.execute({
    sql: 'DELETE FROM agent_share WHERE session_id = ?',
    args: [sessionId],
  });
  await db.execute({
    sql: 'DELETE FROM agent_session WHERE id = ?',
    args: [sessionId],
  });
}

/** 重命名会话（仅改标题，不更新 updated_at，避免排序跳动）。 */
export async function renameAgentSession(sessionId: number, title: string): Promise<boolean> {
  const trimmed = title.trim();
  if (!trimmed) return false;
  const db = await getDb();
  const r = await db.execute({
    sql: 'UPDATE agent_session SET title = ? WHERE id = ?',
    args: [trimmed, sessionId],
  });
  return r.rowsAffected > 0;
}

/** 更新会话标题与更新时间。 */
export async function touchAgentSession(sessionId: number, title?: string) {
  const db = await getDb();
  await db.execute({
    sql: 'UPDATE agent_session SET updated_at = datetime(\'now\'), title = COALESCE(?, title) WHERE id = ?',
    args: [title ?? null, sessionId],
  });
}

type AgentTreeRow = {
  id: number;
  role: string;
  content: string;
  meta: {
    toolCall?: { name: string; args: Record<string, unknown>; status?: string };
    toolResult?: { name: string; ok: boolean; content: string };
    contextCompact?: boolean;
    summarizedCount?: number;
    turnId?: string;
  } | null;
  parent_id: number | null;
  selected_child_id: number | null;
  created_at?: unknown;
};

function isToolResultContent(content: string): boolean {
  return content.startsWith('【工具');
}

/** 读取会话的完整消息树与当前根。 */
async function readAgentTree(db, sessionId: number): Promise<{
  rootId: number | null;
  rows: AgentTreeRow[];
  byId: Map<number, AgentTreeRow>;
}> {
  const session = await db.execute({
    sql: 'SELECT root_message_id FROM agent_session WHERE id = ?',
    args: [sessionId],
  });
  const result = await db.execute({
    sql: 'SELECT id, role, content, meta, parent_id, selected_child_id, created_at FROM agent_message WHERE session_id = ? ORDER BY id ASC',
    args: [sessionId],
  });
  const rows: AgentTreeRow[] = result.rows.map((r: Record<string, unknown>) => ({
    id: rowId(r.id),
    role: String(r.role),
    content: String(r.content),
    meta: parseJsonOrNull(r.meta as string) as AgentTreeRow['meta'],
    parent_id: r.parent_id == null ? null : Number(r.parent_id),
    selected_child_id: r.selected_child_id == null ? null : Number(r.selected_child_id),
    created_at: r.created_at,
  }));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const rootRaw = session.rows[0]?.root_message_id;
  return { rootId: rootRaw == null ? null : Number(rootRaw), rows, byId };
}

/** 沿 selected_child_id 走当前可见分支。 */
function visibleAgentPath(tree: { rootId: number | null; byId: Map<number, AgentTreeRow> }): AgentTreeRow[] {
  const out: AgentTreeRow[] = [];
  const seen = new Set<number>();
  let cur = tree.rootId;
  while (cur != null && !seen.has(cur)) {
    const row = tree.byId.get(cur);
    if (!row) break;
    seen.add(cur);
    out.push(row);
    cur = row.selected_child_id;
  }
  return out;
}

/** 找到可见分支的叶子；新消息默认挂在这里。 */
async function findVisibleLeafId(db, sessionId: number): Promise<number | null> {
  const session = await db.execute({
    sql: 'SELECT root_message_id FROM agent_session WHERE id = ?',
    args: [sessionId],
  });
  let cur = session.rows[0]?.root_message_id == null ? null : Number(session.rows[0].root_message_id);
  const seen = new Set<number>();
  while (cur != null && !seen.has(cur)) {
    seen.add(cur);
    const r = await db.execute({
      sql: 'SELECT selected_child_id FROM agent_message WHERE id = ? AND session_id = ?',
      args: [cur, sessionId],
    });
    if (r.rows.length === 0) break;
    const next = r.rows[0].selected_child_id;
    if (next == null) return cur;
    cur = Number(next);
  }
  return cur;
}

/** 最近的用户消息祖先（跳过工具结果），重新生成与版本分组共用。 */
function findTurnUser(row: AgentTreeRow, byId: Map<number, AgentTreeRow>): AgentTreeRow | null {
  let cur = row;
  const seen = new Set<number>();
  while (cur.parent_id != null && !seen.has(cur.parent_id)) {
    seen.add(cur.parent_id);
    const parent = byId.get(cur.parent_id);
    if (!parent) return null;
    if (parent.role === 'user' && !isToolResultContent(parent.content)) return parent;
    cur = parent;
  }
  return null;
}

/** target 到 turnUser 之间的直接子节点（切换整条分支的入口）。 */
function directChildUnder(
  turnUserId: number,
  target: AgentTreeRow,
  byId: Map<number, AgentTreeRow>,
): number | null {
  let cur = target;
  const seen = new Set<number>();
  while (cur.parent_id != null && !seen.has(cur.parent_id)) {
    if (cur.parent_id === turnUserId) return cur.id;
    seen.add(cur.parent_id);
    const parent = byId.get(cur.parent_id);
    if (!parent) return null;
    cur = parent;
  }
  return null;
}

/** 追加一条会话消息；不传 parentId 时挂到当前可见分支叶子。
 *  显式 parentId=null 表示新的根（编辑首条用户消息时使用）。 */
export async function appendAgentMessage(
  sessionId: number,
  role: string,
  content: string,
  meta?: unknown,
  parentId?: number | null,
): Promise<number> {
  const db = await getDb();
  const tx = await db.transaction('write');
  try {
    const parent = parentId !== undefined ? parentId : await findVisibleLeafId(tx, sessionId);
    const ins = await tx.execute({
      sql: 'INSERT INTO agent_message (session_id, role, content, meta, parent_id) VALUES (?, ?, ?, ?, ?)',
      args: [sessionId, role, content, meta != null ? JSON.stringify(meta) : null, parent],
    });
    const id = Number(ins.lastInsertRowid);
    if (parent == null) {
      await tx.execute({
        sql: 'UPDATE agent_session SET root_message_id = ? WHERE id = ?',
        args: [id, sessionId],
      });
    } else {
      await tx.execute({
        sql: 'UPDATE agent_message SET selected_child_id = ? WHERE id = ? AND session_id = ?',
        args: [id, parent, sessionId],
      });
    }
    await tx.commit();
    return id;
  } catch (err) {
    try { await tx.rollback(); } catch { /* 已失效的事务 */ }
    throw err;
  }
}

/**
 * 上下文压缩的原子落库：摘要成为新的根，第一层旧消息挂到摘要下。
 * 旧分支不删除——既保留历史，也让用户切回旧版本；它们只是不在可见路径上。
 */
export async function compactAgentMessages(
  sessionId: number,
  firstKeptMessageId: number,
  summaryContent: string,
  meta?: Record<string, unknown>,
): Promise<number> {
  const db = await getDb();
  const tx = await db.transaction('write');
  try {
    const keep = await tx.execute({
      sql: 'SELECT id FROM agent_message WHERE id = ? AND session_id = ?',
      args: [firstKeptMessageId, sessionId],
    });
    if (keep.rows.length === 0) throw new Error('压缩起点消息不存在');
    const ins = await tx.execute({
      sql: 'INSERT INTO agent_message (session_id, role, content, meta, parent_id, selected_child_id) VALUES (?, ?, ?, ?, NULL, ?)',
      args: [sessionId, 'system', summaryContent, meta != null ? JSON.stringify(meta) : null, firstKeptMessageId],
    });
    const summaryId = Number(ins.lastInsertRowid);
    await tx.execute({
      sql: 'UPDATE agent_message SET parent_id = ? WHERE id = ?',
      args: [summaryId, firstKeptMessageId],
    });
    await tx.execute({
      sql: 'UPDATE agent_session SET root_message_id = ? WHERE id = ?',
      args: [summaryId, sessionId],
    });
    await tx.commit();
    return summaryId;
  } catch (err) {
    try { await tx.rollback(); } catch { /* 已失效的事务 */ }
    throw err;
  }
}

/** 编辑重发：在源用户消息的父节点下插入兄弟消息（不删旧分支）。 */
export async function forkAgentUserMessage(
  sessionId: number,
  messageId: number,
  newContent: string,
): Promise<number | null> {
  const db = await getDb();
  const tree = await readAgentTree(db, sessionId);
  const source = tree.byId.get(messageId);
  if (!source || source.role !== 'user' || isToolResultContent(source.content)) return null;
  if (!visibleAgentPath(tree).some((r) => r.id === messageId)) return null;
  return appendAgentMessage(sessionId, 'user', newContent, undefined, source.parent_id);
}

/** 重新生成的源用户消息；只接受当前可见的最终助手回复。 */
export async function getAgentRegenerateSource(
  sessionId: number,
  assistantMessageId: number,
): Promise<{ id: number; content: string } | null> {
  const db = await getDb();
  const tree = await readAgentTree(db, sessionId);
  const target = tree.byId.get(assistantMessageId);
  if (!target || target.role !== 'assistant' || target.meta?.toolCall) return null;
  const visible = new Set(visibleAgentPath(tree).map((r) => r.id));
  if (!visible.has(target.id)) return null;
  const turn = findTurnUser(target, tree.byId);
  if (!turn || !visible.has(turn.id)) return null;
  return { id: turn.id, content: turn.content };
}

/** 分支版本信息：用户消息按父节点分组，最终回复按所属用户回合分组。 */
export async function getAgentMessageVersions(
  sessionId: number,
): Promise<Record<string, { ids: number[]; index: number }>> {
  const db = await getDb();
  const tree = await readAgentTree(db, sessionId);
  const visible = new Set(visibleAgentPath(tree).map((r) => r.id));
  const groups = new Map<string, number[]>();
  const add = (key: string, id: number) => {
    const list = groups.get(key) ?? [];
    if (!list.includes(id)) list.push(id);
    groups.set(key, list);
  };

  for (const row of tree.rows) {
    if (row.role === 'user' && !isToolResultContent(row.content)) {
      add(`p:${row.parent_id ?? 'root'}`, row.id);
    } else if (row.role === 'assistant' && !row.meta?.toolCall) {
      const turn = findTurnUser(row, tree.byId);
      if (turn) add(`t:${turn.id}`, row.id);
    }
  }

  const out: Record<string, { ids: number[]; index: number }> = {};
  for (const ids of groups.values()) {
    if (ids.length < 2 || !ids.some((id) => visible.has(id))) continue;
    const sorted = [...ids].sort((a, b) => a - b);
    sorted.forEach((id, index) => { out[String(id)] = { ids: sorted, index }; });
  }
  return out;
}

/** 切换版本：用户消息切父节点的选中子分支；助手回复切其用户回合的分支入口。 */
export async function selectAgentMessageVersion(sessionId: number, messageId: number): Promise<boolean> {
  const db = await getDb();
  const tree = await readAgentTree(db, sessionId);
  const target = tree.byId.get(messageId);
  if (!target) return false;
  const visibleIds = new Set(visibleAgentPath(tree).map((r) => r.id));

  if (target.role === 'user' && !isToolResultContent(target.content)) {
    if (target.parent_id != null) {
      if (!visibleIds.has(target.parent_id)) return false;
      await db.execute({
        sql: 'UPDATE agent_message SET selected_child_id = ? WHERE id = ? AND session_id = ?',
        args: [target.id, target.parent_id, sessionId],
      });
      return true;
    }
    const root = tree.rootId == null ? null : tree.byId.get(tree.rootId);
    // 压缩摘要成为根后，旧的根级用户消息不可再被切回
    if (!root || root.role !== 'user' || isToolResultContent(root.content)) return false;
    await db.execute({
      sql: 'UPDATE agent_session SET root_message_id = ? WHERE id = ?',
      args: [target.id, sessionId],
    });
    return true;
  }

  if (target.role === 'assistant' && !target.meta?.toolCall) {
    const turn = findTurnUser(target, tree.byId);
    if (!turn || !visibleIds.has(turn.id)) return false;
    const child = directChildUnder(turn.id, target, tree.byId);
    if (child == null) return false;
    await db.execute({
      sql: 'UPDATE agent_message SET selected_child_id = ? WHERE id = ? AND session_id = ?',
      args: [child, turn.id, sessionId],
    });
    return true;
  }

  return false;
}

/** 读取会话当前可见分支（正序）。旧分支保留在库中但不在返回结果里。 */
export async function getAgentMessages(sessionId: number) {
  const db = await getDb();
  const tree = await readAgentTree(db, sessionId);
  let rows = visibleAgentPath(tree);
  // 迁移前异常数据兜底：根未回填时至少不让历史消失
  if (rows.length === 0 && tree.rows.length > 0) rows = tree.rows;
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    content: r.content,
    meta: r.meta,
    created_at: r.created_at,
  }));
}

/**
 * 创建会话分享（幂等：同一会话复用已有 token）。
 * token 为公开链接凭据（128 位随机串），任何持有者可只读访问该会话。
 * B5 同款加固:固定 randomBytes 熵源,无 Date.now+Math.random 弱熵 fallback。
 */
export async function createAgentShare(sessionId: number): Promise<{ token: string; expiresAt: string }> {
  const db = await getDb();
  const existing = await db.execute({
    sql: `SELECT token, expires_at FROM agent_share
          WHERE session_id = ? AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > datetime('now'))
          ORDER BY id DESC LIMIT 1`,
    args: [sessionId],
  });
  if (existing.rows[0]?.token) {
    return {
      token: String(existing.rows[0].token),
      expiresAt: String(existing.rows[0].expires_at || ''),
    };
  }
  const token = crypto.randomBytes(16).toString('hex');
  await db.execute({
    sql: "INSERT INTO agent_share (token, session_id, expires_at) VALUES (?, ?, datetime('now', '+7 days'))",
    args: [token, sessionId],
  });
  const created = await db.execute({
    sql: 'SELECT expires_at FROM agent_share WHERE token = ?',
    args: [token],
  });
  return { token, expiresAt: String(created.rows[0]?.expires_at || '') };
}

/** 撤销会话的全部有效分享链接。 */
export async function revokeAgentShare(sessionId: number): Promise<number> {
  const db = await getDb();
  const r = await db.execute({
    sql: "UPDATE agent_share SET revoked_at = datetime('now') WHERE session_id = ? AND revoked_at IS NULL",
    args: [sessionId],
  });
  return r.rowsAffected;
}

/** 读取分享会话（只读：标题 + 全部消息）；过期、撤销或不存在返回 null。 */
export async function getSharedSession(token: string) {
  const db = await getDb();
  const share = await db.execute({
    sql: `SELECT s.id, s.title, a.expires_at
          FROM agent_share a JOIN agent_session s ON s.id = a.session_id
          WHERE a.token = ? AND a.revoked_at IS NULL
            AND (a.expires_at IS NULL OR a.expires_at > datetime('now'))`,
    args: [token],
  });
  const row = share.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const messages = await getAgentMessages(rowId(row.id));
  return { title: row.title || '未命名会话', messages, expiresAt: row.expires_at ? String(row.expires_at) : null };
}

/**
 * Date → SQLite datetime 格式（'YYYY-MM-DD HH:MM:SS'）。
 * 与 datetime('now') 默认值对齐，避免 'T' 与 ' ' 格式混用导致
 * 字符串比较错位（'2026-08-19 02:00' < '2026-08-19T02:00Z' 恒成立，C9）。
 */
function isoToSqlite(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** 解析可空 JSON 字段（对象或 null）。 */
function parseJsonOrNull(str: string | null) {
  if (!str) return null;
  try { return JSON.parse(str); } catch { return null; }
}

function tryParseJson(str) {
  if (!str || typeof str !== 'string') return [];
  try {
    const parsed = JSON.parse(str);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

// ── F2: Signal Detail ──

/**
 * Get a single signal's full detail, joining news_archive and event_threads.
 * Returns null if the signal ID does not exist.
 */
export async function getSignalById(id: number) {
  const db = await getDb();
  const result = await db.execute({
    sql: `
      SELECT a.*, n.source, n.content as news_content, n.published_at, n.docurl,
             et.title as thread_title, et.stage as thread_stage, et.confidence as thread_confidence,
             et.id as thread_id
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      LEFT JOIN event_threads et ON et.id = (
        SELECT ets.thread_id
        FROM event_thread_signal ets
        JOIN event_threads t ON t.id = ets.thread_id
        WHERE ets.signal_id = a.id
        ORDER BY t.created_at DESC
        LIMIT 1
      )
      WHERE a.id = ?
    `,
    args: [id],
  });
  if (result.rows.length === 0) return null;

  const row: Record<string, unknown> = result.rows[0] as Record<string, unknown>;
  return {
    id: rowId(row.id),
    news_id: rowId(row.news_id),
    signal_score: row.signal_score,
    category: row.category,
    impact_level: row.impact_level,
    sentiment: row.sentiment,
    summary: row.summary,
    deep_analysis: row.deep_analysis || null,
    industries: tryParseJson(row.industries as string),
    companies: tryParseJson(row.companies as string),
    tags: tryParseJson(row.tags as string),
    analyzed_at: row.analyzed_at,
    // from news_archive
    source: row.source,
    content: row.news_content,
    published_at: row.published_at,
    docurl: (row.docurl as string) || null,
    // from event_threads (conditionally present)
    event_thread: (row.thread_id != null)
      ? {
          id: rowId(row.thread_id),
          title: row.thread_title,
          stage: row.thread_stage,
          confidence: row.thread_confidence,
        }
      : null,
  };
}

/**
 * Get signals related to the given signal — same industries or companies,
 * excluding the signal itself. Returns the most recent matches.
 */
export async function getRelatedSignals(
  id: number,
  industries: string[],
  companies: string[],
  limit = 5,
  daysBack = 90,
) {
  const db = await getDb();

  // Build LIKE clauses from industries and companies
  const conditions: string[] = [];
  const args: (string | number)[] = [];

  for (const ind of industries) {
    conditions.push('EXISTS (SELECT 1 FROM json_each(a.industries) WHERE json_each.value = ?)');
    args.push(ind);
  }
  for (const comp of companies) {
    conditions.push('EXISTS (SELECT 1 FROM json_each(a.companies) WHERE json_each.value = ?)');
    args.push(comp);
  }

  if (conditions.length === 0) return [];

  // 时间下界:无界时 json_each 对全表逐行求值,signal 页每次 ISR 再生成都全量扫描。
  // 90 天窗口与「相关信号」语义相符,且让规划器可先走 idx_news_published 范围。
  const since = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000).toISOString();
  args.push(id, since, limit);

  const result = await db.execute({
    sql: `
      SELECT a.id, a.signal_score, a.category, a.industries, a.summary, n.published_at
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      WHERE (${conditions.join(" OR ")})
        AND a.id != ?
        AND a.signal_score >= 3
        AND n.published_at >= ?
      ORDER BY n.published_at DESC
      LIMIT ?
    `,
    args,
  });

  return result.rows.map((row: Record<string, unknown>) => ({
    id: rowId(row.id),
    signal_score: row.signal_score,
    category: row.category,
    industries: tryParseJson(row.industries as string),
    summary: row.summary,
    published_at: row.published_at,
  }));
}

// ── F3: Search ──

/**
 * Search signals by keyword across content, summary, deep_analysis, industries, companies.
 * Supports optional score and time-range filtering with cursor-based pagination.
 */
export async function searchSignals({
  query,
  minScore = 1,
  hoursBack = 168,
  cursor,
  limit = 20,
}: {
  query: string;
  minScore?: number;
  hoursBack?: number;
  cursor?: number | null;
  limit?: number;
}) {
  const db = await getDb();
  const safeQuery = String(query).trim();
  if (safeQuery.length < 2) return { items: [], nextCursor: null, total: 0 };

  const safeHours = Number.isFinite(hoursBack) ? Math.min(hoursBack, 2160) : 168;
  const safeMin = Number.isFinite(minScore) ? Math.min(5, Math.max(1, minScore)) : 1;
  const safeLimit = Math.min(limit || 20, 50);
  const since = new Date(Date.now() - safeHours * 60 * 60 * 1000).toISOString();
  const offset = cursor || 0;

  // Escape LIKE special characters for literal matching
  const escaped = safeQuery
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
  const likePattern = `%${escaped}%`;

  const countSql = `
      SELECT COUNT(*) as total
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      WHERE n.published_at >= ?
        AND a.signal_score >= ?
        AND (
          n.content LIKE ? ESCAPE '\\'
          OR a.summary LIKE ? ESCAPE '\\'
          OR a.deep_analysis LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM json_each(a.industries) WHERE json_each.value LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM json_each(a.companies) WHERE json_each.value LIKE ? ESCAPE '\\')
        )
    `;
  const countArgs = [since, safeMin, likePattern, likePattern, likePattern, likePattern, likePattern];

  const selectSql = `
      SELECT a.id, a.signal_score, a.category, a.impact_level, a.industries, a.companies,
             a.sentiment, a.summary, n.content as news_content, n.source, n.published_at
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      WHERE n.published_at >= ?
        AND a.signal_score >= ?
        AND (
          n.content LIKE ? ESCAPE '\\'
          OR a.summary LIKE ? ESCAPE '\\'
          OR a.deep_analysis LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM json_each(a.industries) WHERE json_each.value LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM json_each(a.companies) WHERE json_each.value LIKE ? ESCAPE '\\')
        )
      ORDER BY a.signal_score DESC, n.published_at DESC
      LIMIT ? OFFSET ?
    `;
  const selectArgs = [since, safeMin, likePattern, likePattern, likePattern, likePattern, likePattern, safeLimit + 1, offset];

  const mapRows = (rows: Record<string, unknown>[]) =>
    rows.map((row) => ({
      id: rowId(row.id),
      signal_score: row.signal_score,
      category: row.category,
      impact_level: row.impact_level,
      industries: tryParseJson(row.industries as string),
      companies: tryParseJson(row.companies as string),
      sentiment: row.sentiment,
      summary: row.summary,
      source: row.source,
      published_at: row.published_at,
    }));

  // 首屏：COUNT + SELECT 一并缓存；翻页跳过 COUNT 全表扫描
  if (offset === 0) {
    return cachedRead(
      readCacheKey(['search', safeQuery, safeHours, safeMin, safeLimit]),
      READ_CACHE_TTL.search,
      async () => {
        const [countResult, result] = await Promise.all([
          db.execute({ sql: countSql, args: countArgs }),
          db.execute({ sql: selectSql, args: selectArgs }),
        ]);
        const total = Number((countResult.rows[0] as Record<string, unknown>)?.total) || 0;
        const rows = result.rows.slice(0, safeLimit);
        const hasMore = result.rows.length > safeLimit;
        return {
          items: mapRows(rows as Record<string, unknown>[]),
          nextCursor: hasMore ? offset + safeLimit : null,
          total,
        };
      },
    );
  }

  const result = await db.execute({ sql: selectSql, args: selectArgs });
  const rows = result.rows.slice(0, safeLimit);
  const hasMore = result.rows.length > safeLimit;

  return {
    items: mapRows(rows as Record<string, unknown>[]),
    nextCursor: hasMore ? offset + safeLimit : null,
    total: 0,
  };
}

// ── F4: Stats with Trend Comparison ──

/**
 * Get analysis stats for two time windows, enabling period-over-period comparison.
 * `currentHoursBack` is the main window; `previousHoursBack` is the comparison window
 * ending where the current window begins.
 */
export async function getAnalysisStatsWithComparison(
  currentHoursBack = 24,
  previousHoursBack = 24,
  industries: string[] | null = null,
) {
  return cachedRead(
    industryCacheKey('statsCmp', currentHoursBack, industries, String(previousHoursBack)),
    READ_CACHE_TTL.analysisAgg,
    async () => {
  const db = await getDb();
  const safeCur = Number.isFinite(currentHoursBack) ? Math.min(currentHoursBack, 720) : 24;
  const safePrev = Number.isFinite(previousHoursBack) ? Math.min(previousHoursBack, 720) : 24;
  const now = Date.now();
  const currentSince = new Date(now - safeCur * 60 * 60 * 1000).toISOString();
  const previousSince = new Date(now - (safeCur + safePrev) * 60 * 60 * 1000).toISOString();
  const previousUntil = currentSince;

  const indFilter = industryFilterClause(industries);
  const queryStats = (since: string, until?: string) => {
    const conditions = until
      ? `n.published_at >= ? AND n.published_at < ?`
      : `n.published_at >= ?`;
    const args: string[] = until ? [since, until] : [since];
    return db.execute({
      sql: `
        SELECT
          COUNT(*) as total_signals,
          COALESCE(MAX(a.signal_score), 0) as max_score,
          COALESCE(ROUND(AVG(a.signal_score), 1), 0) as avg_score,
          COALESCE(SUM(CASE WHEN a.signal_score = 5 THEN 1 ELSE 0 END), 0) as critical_count,
          COALESCE(SUM(CASE WHEN a.signal_score = 4 THEN 1 ELSE 0 END), 0) as significant_count
        FROM analysis_result a
        JOIN news_archive n ON n.id = a.news_id
        WHERE ${conditions}${indFilter.clause}
      `,
      args: [...args, ...indFilter.args],
    });
  };

  const [currentResult, previousResult] = await Promise.all([
    queryStats(currentSince),
    queryStats(previousSince, previousUntil),
  ]);

  const defaultStats = { total_signals: 0, max_score: 0, avg_score: 0, critical_count: 0, significant_count: 0 };

  return {
    current: (currentResult.rows[0] as Record<string, unknown>) || defaultStats,
    previous: (previousResult.rows[0] as Record<string, unknown>) || defaultStats,
  };
    },
  );
}

// ── F6: Company Dimension ──

/**
 * Get company-level signal aggregation for the heatmap (top 10 companies by mention count).
 * Only includes signals with score >= 3.
 */
export async function getCompanyHeatmap(hoursBack = 24, industries: string[] | null = null) {
  return cachedRead(
    industryCacheKey('companyHeatmap', hoursBack, industries),
    READ_CACHE_TTL.analysisAgg,
    async () => {
  const db = await getDb();
  const safeHours = Number.isFinite(hoursBack) && hoursBack > 0 ? hoursBack : 24;
  const since = new Date(Date.now() - safeHours * 60 * 60 * 1000).toISOString();
  const indFilter = industryFilterClause(industries);
  const result = await db.execute({
    sql: `
      SELECT jc.value AS company,
             COUNT(*) AS signalCount,
             ROUND(AVG(a.signal_score), 1) AS avgScore
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      JOIN json_each(a.companies) AS jc
      WHERE n.published_at >= ?
        AND a.signal_score >= 3
        AND a.companies IS NOT NULL
        AND json_valid(a.companies)${indFilter.clause}
      GROUP BY jc.value
      ORDER BY signalCount DESC
      LIMIT 10
    `,
    args: [since, ...indFilter.args],
  });

  return result.rows.map((r: Record<string, unknown>) => ({
    company: r.company,
    signalCount: Number(r.signalCount) || 0,
    avgScore: Number(r.avgScore) || 0,
  }));
    },
  );
}

// ── F7: Backtest by Industry ──

/**
 * Get backtest summary grouped by industry (instead of signal_score).
 * 下限过滤统一 ≥3(与 market.getBacktestSummary 一致);展示分层(10/30)由 UI 层全权管控,
 * 低样本行业在 UI 显示「数据积累中」占位而非被 SQL 静默吃掉。
 */
export async function getBacktestByIndustry(daysBack = 30) {
  const safeDays = Number.isFinite(daysBack) ? Math.max(1, daysBack) : 30;
  // 信号/线索页 ISR 与多处调用重复取同一份聚合，按窗口缓存（回测每交易日只重建数次）
  return cachedRead(
    readCacheKey(['backtestByIndustry', safeDays]),
    READ_CACHE_TTL.analysisAgg,
    async () => {
      const db = await getDb();
      const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const result = await db.execute({
        sql: `
          SELECT industry,
                 COUNT(*) as samples,
                 COALESCE(ROUND(AVG(day_1_return), 2), 0) as avg_d1,
                 COALESCE(ROUND(AVG(day_3_return), 2), 0) as avg_d3,
                 COALESCE(ROUND(AVG(day_7_return), 2), 0) as avg_d7,
                 SUM(CASE WHEN direction IN ('long', 'short') THEN 1 ELSE 0 END) as directional_count,
                 -- 方向命中率:看多事件次日涨/看空事件次日跌为胜;
                 -- 分母 = 仅带方向(long/short)事件;中性/混合/遗留 NULL 不计(口径见 UI tooltip)
                 ROUND(SUM(CASE WHEN (direction = 'long' AND day_1_return > 0) OR (direction = 'short' AND day_1_return < 0) THEN 1 ELSE 0 END) * 100.0 / NULLIF(SUM(CASE WHEN direction IN ('long', 'short') THEN 1 ELSE 0 END), 0), 1) as win_rate
          FROM backtest_result
          WHERE day_1_return IS NOT NULL
            AND industry IS NOT NULL
            AND signal_date >= ?
          GROUP BY industry
          HAVING COUNT(*) >= 3
          ORDER BY samples DESC
        `,
        args: [since],
      });

      return result.rows.map((row: Record<string, unknown>) => ({
        industry: row.industry,
        samples: row.samples,
        avg_d1: row.avg_d1,
        avg_d3: row.avg_d3,
        avg_d7: row.avg_d7,
        directional_count: row.directional_count,
        win_rate: row.win_rate,
      }));
    },
  );
}

/**
 * Get high-score signals for ISR pre-rendering (F2: getStaticPaths).
 * Returns signal IDs with score >= minScore from the past daysBack days.
 */
export async function getHighScoreSignals({
  daysBack = 7,
  minScore = 4,
  limit = 200,
}: {
  daysBack?: number;
  minScore?: number;
  limit?: number;
} = {}) {
  const db = await getDb();
  const safeDays = Number.isFinite(daysBack) ? Math.min(daysBack, 90) : 7;
  const safeMin = Number.isFinite(minScore) ? Math.min(5, Math.max(1, minScore)) : 4;
  const safeLimit = Number.isFinite(limit) ? Math.min(limit, 500) : 200;
  const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000).toISOString();
  const result = await db.execute({
    sql: `
      SELECT a.id
      FROM analysis_result a
      JOIN news_archive n ON n.id = a.news_id
      WHERE n.published_at >= ?
        AND a.signal_score >= ?
      ORDER BY a.signal_score DESC, n.published_at DESC
      LIMIT ?
    `,
    args: [since, safeMin, safeLimit],
  });
  return result.rows.map((r: Record<string, unknown>) => ({ id: rowId(r.id) }));
}

// ── Event Log (append-only, spec §10.2 原则2"模型可见即记录") ──

/** 领域事件类型。 */
export const EVENT_TYPES = {
  NEWS_INGESTED: 'news.ingested',
  SIGNAL_SCORED: 'signal.scored',
  ENTITY_MAPPED: 'entity.mapped',
  THREAD_LINKED: 'thread.linked',
  AGENT_QUERY: 'agent.query',
} as const;

/**
 * 追加一条领域事件（只增不改，历史不可变）。
 * payload 为可 JSON 序列化的附加数据。
 */
export async function logEvent(
  eventType: string,
  opts: { entityId?: number | null; payload?: unknown } = {},
) {
  try {
    const db = await getDb();
    await db.execute({
      sql: 'INSERT INTO event_log (event_type, entity_id, payload) VALUES (?, ?, ?)',
      args: [
        eventType,
        opts.entityId ?? null,
        opts.payload != null ? JSON.stringify(opts.payload) : null,
      ],
    });
  } catch (err) {
    // 事件日志不允许阻断主流程
    console.error(`[event-log] Failed to log ${eventType}:`, err.message);
  }
}

/**
 * 事件日志保留策略:清理超过 retentionDays 的埋点行。
 * append-only 表若无保留策略会无限膨胀;调用方(写路径 /api/events)
 * 每小时至多触发一次,不阻塞主流程。
 */
export async function pruneEventLog(retentionDays = 90) {
  const safeDays = Number.isFinite(retentionDays) ? Math.max(retentionDays, 30) : 90;
  try {
    const db = await getDb();
    // 直接比较 created_at(与写入同为 datetime('now') 的 'YYYY-MM-DD HH:MM:SS' 格式):
    // julianday(created_at) 对列做函数运算 → 无法用 idx_event_created,表越大扫得越贵
    const cutoff = isoToSqlite(new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000));
    await db.execute({
      sql: 'DELETE FROM event_log WHERE created_at < ?',
      args: [cutoff],
    });
  } catch (err) {
    // 清理失败不允许影响埋点写入
    console.error('[event-log] prune failed:', err.message);
  }
}

/**
 * P2.1 埋点按日聚合：每天每类事件计数 + 独立 session 数。
 * 供 P2.5 验证报告使用（json_extract 依赖 SQLite JSON1，libsql 内置）。
 */
export async function getEventAnalytics(days = 7) {
  const db = await getDb();
  const safeDays = Number.isFinite(days) ? Math.min(Math.max(days, 1), 90) : 7;
  // created_at 为 'YYYY-MM-DD HH:MM:SS'(datetime('now'));用同格式边界比较,
  // 原 toISOString() 的 'T' 分隔符在同日内排序大于空格 → 窗口边界日整日被排除
  const since = isoToSqlite(new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000));
  const result = await db.execute({
    sql: `SELECT date(created_at) as day, event_type,
                 COUNT(*) as count,
                 COUNT(DISTINCT json_extract(payload, '$.session')) as sessions
          FROM event_log
          WHERE created_at >= ?
          GROUP BY day, event_type
          ORDER BY day DESC, event_type`,
    args: [since],
  });
  return result.rows.map((r: Record<string, unknown>) => ({
    day: r.day,
    event_type: r.event_type,
    count: Number(r.count || 0),
    sessions: Number(r.sessions || 0),
  }));
}

/**
 * P2.5 价值指标聚合：事件类型汇总 + 独立访问 + 周回访。
 * - uniqueSessions：观察窗口内去重 session 数（30 天 TTL，近似独立用户）
 * - events：每类事件 count + 去重 session 数
 * - weeklyReturn：recentSessions（最近 7 天去重 session）中有多少也在
 *   前一个 7 天窗口出现过（跨周回访，即周回访率的分子/分母）
 */
export async function getEventMetrics(days = 7) {
  const safeDays = Number.isFinite(days) ? Math.min(Math.max(days, 1), 90) : 7;
  return cachedRead(readCacheKey(['eventMetrics', safeDays]), READ_CACHE_TTL.eventMetrics, async () => {
    const db = await getDb();
    const now = Date.now();
    // 与 created_at(datetime('now') 空格格式)同格式比较,见 getEventAnalytics 注释
    const since = isoToSqlite(new Date(now - safeDays * 24 * 60 * 60 * 1000));

    const [typeRows, sessionRows, weeklyRows] = await Promise.all([
      db.execute({
        sql: `SELECT event_type, COUNT(*) as count,
                     COUNT(DISTINCT json_extract(payload, '$.session')) as sessions
              FROM event_log
              WHERE created_at >= ?
              GROUP BY event_type`,
        args: [since],
      }),
      db.execute({
        sql: `SELECT COUNT(DISTINCT json_extract(payload, '$.session')) as total
              FROM event_log
              WHERE created_at >= ?`,
        args: [since],
      }),
      // 周回访：最近 7 天去重 session ∩ 前 7 天窗口去重 session
      db.execute({
        sql: `SELECT COUNT(*) as recent_sessions,
                     SUM(CASE WHEN older.session IS NOT NULL THEN 1 ELSE 0 END) as returning_sessions
              FROM (
                SELECT DISTINCT json_extract(payload, '$.session') as session
                FROM event_log
                WHERE created_at >= ? AND created_at < ?
              ) recent
              LEFT JOIN (
                SELECT DISTINCT json_extract(payload, '$.session') as session
                FROM event_log
                WHERE created_at >= ? AND created_at < ?
              ) older ON recent.session = older.session`,
        args: [
          isoToSqlite(new Date(now - 7 * 24 * 60 * 60 * 1000)),
          isoToSqlite(new Date(now)),
          isoToSqlite(new Date(now - 14 * 24 * 60 * 60 * 1000)),
          isoToSqlite(new Date(now - 7 * 24 * 60 * 60 * 1000)),
        ],
      }),
    ]);

    const weeklyRow = weeklyRows.rows[0] as Record<string, unknown> | undefined;
    return {
      uniqueSessions: Number(sessionRows.rows[0]?.total || 0),
      events: typeRows.rows.map((r: Record<string, unknown>) => ({
        event_type: r.event_type as string,
        count: Number(r.count || 0),
        sessions: Number(r.sessions || 0),
      })),
      weeklyReturn: {
        recentSessions: Number(weeklyRow?.recent_sessions || 0),
        returning: Number(weeklyRow?.returning_sessions || 0),
      },
    };
  });
}
