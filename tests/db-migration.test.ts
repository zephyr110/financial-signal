import path from 'path'
import os from 'os'
import fs from 'fs'
import { describe, it, expect, afterAll, vi } from 'vitest'
import { createClient } from '@libsql/client'

/**
 * 版本化 schema 迁移测试（schema_migrations 表）：
 *  - 新库（无任何版本记录）→ 依序跑到最新版本，表结构齐全
 *  - 老库（旧结构，无 docurl / 无 dedup_key）→ 补齐列、历史去重、回填幂等键
 *  - 遗留老库（PRAGMA user_version=3 + 旧明文会话，无版本表）→ max() 合并 + 回填 + 只跑 v4
 *  - 迁移幂等：重复启动不报错、不重复副作用
 * 每个用例用独立 DB 文件 + vi.resetModules 重载 lib/db（模块级 client 单例）。
 * 隔离:删除 Turso 环境变量——迁移测试含去重 DELETE/INSERT,严禁连共享远程库。
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-migration-test-'))

/** 手工造一个旧结构库：无 docurl 列、event_threads 无 dedup_key，含重复标题行。 */
async function buildOldDb(file: string) {
  const db = createClient({ url: `file:${file}` })
  await db.executeMultiple(`
    CREATE TABLE news_archive (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL, source_id TEXT NOT NULL,
      title TEXT, content TEXT NOT NULL, published_at TEXT NOT NULL
    );
    CREATE TABLE event_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, news_ids TEXT NOT NULL, narrative TEXT NOT NULL,
      stage TEXT NOT NULL, confidence TEXT NOT NULL,
      industries TEXT, watch_points TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO news_archive (source, source_id, title, content, published_at)
      VALUES ('sina', 's1', 't', 'c1', '2026-08-23T00:00:00Z');
    INSERT INTO event_threads (title, news_ids, narrative, stage, confidence) VALUES
      (' 央行降准 ', '[]', 'n1', 'early', 'high'),
      ('央行降准', '[]', 'n2', 'brewing', 'high');
  `)
  await db.close()
}

async function loadDb(file: string) {
  delete process.env.TURSO_DATABASE_URL
  delete process.env.TURSO_AUTH_TOKEN
  process.env.NEWS_DB_PATH = file
  vi.resetModules()
  const mod = await import('../lib/db')
  return mod
}

/** 还原旧版 migrate 遗留的真实老库:PRAGMA user_version=3(旧机制写)、
 * v1+v2+v3 结构已应用、app_session 表存在但无 user_id 列且存旧明文 token、
 * 无 schema_migrations 表。升级时应:回填 {1,2,3} → 只跑 v4-v9 → 表 {1,2,3,4}。 */
async function buildLegacyDb(file: string) {
  const db = createClient({ url: `file:${file}` })
  await db.executeMultiple(`
    CREATE TABLE news_archive (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL, source_id TEXT NOT NULL,
      title TEXT, content TEXT NOT NULL, published_at TEXT NOT NULL,
      docurl TEXT
    );
    CREATE TABLE event_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, news_ids TEXT NOT NULL, narrative TEXT NOT NULL,
      stage TEXT NOT NULL, confidence TEXT NOT NULL,
      industries TEXT, watch_points TEXT,
      dedup_key TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE app_account (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL
    );
    CREATE TABLE app_session (
      token TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL
    );
    INSERT INTO app_account (username, password_hash, salt) VALUES
      ('admin', 'x', 'x');
    INSERT INTO app_session (token, expires_at) VALUES
      ('oldplain', '2099-01-01T00:00:00.000Z');
  `)
  await db.execute({ sql: 'PRAGMA user_version = 3', args: [] })
  await db.close()
}

describe('schema migration (schema_migrations 表)', () => {
  it('新库:依序迁移到最新版本,核心表齐全', async () => {
    const newFile = path.join(dir, 'new.db')
    const { getDb } = await loadDb(newFile)
    const db = await getDb()

    const r = await db.execute({ sql: 'SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations', args: [] })
    expect(Number(r.rows[0].v)).toBe(30)

    const tables = await db.execute({
      sql: "SELECT name FROM sqlite_master WHERE type='table'",
      args: [],
    })
    const names = tables.rows.map((t) => t.name)
    for (const t of ['news_archive', 'analysis_result', 'event_threads', 'event_thread_signal', 'market_data', 'backtest_result', 'event_log', 'pipeline_run', 'pipeline_cursor', 'agent_session', 'agent_message', 'agent_share', 'app_account', 'app_session', 'app_auth_session', 'app_refresh_token', 'app_auth_config', 'app_settings', 'source_registry', 'source_documents', 'market_bars', 'market_overview', 'limit_pool', 'reports', 'theses', 'positions', 'tasks', 'task_events', 'industry_daily', 'industry_events', 'judgments', 'judgment_evidence', 'alerts', 'overseas_quotes', 'judgment_evaluations', 'agent_turn', 'desk_investigations', 'desk_investigation_steps', 'agent_memory', 'agent_project', 'agent_project_item', 'agent_action', 'margin_overview', 'thesis_audit', 'research_watch', 'research_watch_hit']) {
      expect(names).toContain(t)
    }

    // 新库建表即含 docurl 与 dedup_key,且唯一索引已建
    const newsCols = await db.execute({ sql: 'PRAGMA table_info(news_archive)', args: [] })
    expect(newsCols.rows.some((c) => c.name === 'docurl')).toBe(true)
    const threadCols = await db.execute({ sql: 'PRAGMA table_info(event_threads)', args: [] })
    expect(threadCols.rows.some((c) => c.name === 'dedup_key')).toBe(true)
    // v4:app_session.user_id 列(新库由 v1 建表 + v4 ALTER 得到)
    const sessionCols = await db.execute({ sql: 'PRAGMA table_info(app_session)', args: [] })
    expect(sessionCols.rows.some((c) => c.name === 'user_id')).toBe(true)
    // v7:event_log.created_at 索引(保留清理/窗口聚合按该列过滤)
    const idx = await db.execute({
      sql: "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_event_created'",
      args: [],
    })
    expect(idx.rows).toHaveLength(1)
    // v18:消息分支树三列 + 父节点索引
    const msgCols = await db.execute({ sql: 'PRAGMA table_info(agent_message)', args: [] })
    expect(msgCols.rows.some((c) => c.name === 'parent_id')).toBe(true)
    expect(msgCols.rows.some((c) => c.name === 'selected_child_id')).toBe(true)
    const sessCols = await db.execute({ sql: 'PRAGMA table_info(agent_session)', args: [] })
    expect(sessCols.rows.some((c) => c.name === 'root_message_id')).toBe(true)
    const msgIdx = await db.execute({
      sql: "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_msg_parent'",
      args: [],
    })
    expect(msgIdx.rows).toHaveLength(1)
  })

  it('老库升级:补 docurl/dedup_key 列、历史重复标题去重、回填幂等键、版本号推进', async () => {
    const oldFile = path.join(dir, 'old.db')
    await buildOldDb(oldFile)
    const { getDb } = await loadDb(oldFile)
    const db = await getDb()

    const r = await db.execute({ sql: 'SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations', args: [] })
    expect(Number(r.rows[0].v)).toBe(30)

    const newsCols = await db.execute({ sql: 'PRAGMA table_info(news_archive)', args: [] })
    expect(newsCols.rows.some((c) => c.name === 'docurl')).toBe(true)

    const threadCols = await db.execute({ sql: 'PRAGMA table_info(event_threads)', args: [] })
    expect(threadCols.rows.some((c) => c.name === 'dedup_key')).toBe(true)
    // v4:老库(无 app_session 表)迁移后同样带 user_id 列
    const sessionCols = await db.execute({ sql: 'PRAGMA table_info(app_session)', args: [] })
    expect(sessionCols.rows.some((c) => c.name === 'user_id')).toBe(true)

    // 同标题(规范化后)只保留一行
    const threads = await db.execute({ sql: 'SELECT title, dedup_key FROM event_threads ORDER BY id', args: [] })
    expect(threads.rows).toHaveLength(1)
    expect(threads.rows[0].dedup_key).toBe('央行降准')

    // 唯一索引存在且可防重复插入
    await expect(
      db.execute({
        sql: "INSERT INTO event_threads (title, news_ids, narrative, stage, confidence, dedup_key) VALUES ('央行降准', '[]', 'n3', 'early', 'high', '央行降准')",
        args: [],
      }),
    ).rejects.toThrow(/UNIQUE/i)
  })

  it('遗留老库(PRAGMA=3 + 旧明文会话):回填版本表、只跑 v4-v14、旧会话自然失效', async () => {
    const file = path.join(dir, 'legacy.db')
    await buildLegacyDb(file)
    const { getDb } = await loadDb(file)
    const db = await getDb()

    // 版本表:PRAGMA=3 回填 {1,2,3},再跑 v4 → {1,2,3,4}(单一记录源,无双轨错位)
    const versions = await db.execute({
      sql: 'SELECT version FROM schema_migrations ORDER BY version',
      args: [],
    })
    expect(versions.rows.map((r) => Number(r.version))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30])

    // v2/v3 列保持(不重跑);v4 补 user_id 列
    const newsCols = await db.execute({ sql: 'PRAGMA table_info(news_archive)', args: [] })
    expect(newsCols.rows.some((c) => c.name === 'docurl')).toBe(true)
    const sessionCols = await db.execute({ sql: 'PRAGMA table_info(app_session)', args: [] })
    expect(sessionCols.rows.some((c) => c.name === 'user_id')).toBe(true)

    // 旧明文会话行保留但 user_id=NULL → getSessionUser 的 JOIN 匹配不到 → 自然失效
    const rows = await db.execute({ sql: 'SELECT token, user_id FROM app_session', args: [] })
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0].user_id).toBeNull()
    vi.resetModules()
    const auth = await import('../lib/auth')
    expect(await auth.getSessionUser('oldplain')).toBeNull()

    // 再次启动(新模块实例):版本已最新,零迁移,版本表不变
    vi.resetModules()
    const mod2 = await import('../lib/db')
    const db2 = await mod2.getDb()
    const versions2 = await db2.execute({
      sql: 'SELECT version FROM schema_migrations ORDER BY version',
      args: [],
    })
    expect(versions2.rows.map((r) => Number(r.version))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30])
  })

  it('迁移幂等:已是最新版本时再次加载不报错、不改动数据', async () => {
    const file = path.join(dir, 'idem.db')
    const { getDb } = await loadDb(file)
    const db = await getDb()
    await db.execute({
      sql: "INSERT INTO event_threads (title, news_ids, narrative, stage, confidence, dedup_key) VALUES ('测试线程', '[]', 'n', 'early', 'high', '测试线程')",
      args: [],
    })

    // 重新加载(新模块实例 + 同一文件)→ 版本已最新,迁移跳过
    vi.resetModules()
    const mod2 = await import('../lib/db')
    const db2 = await mod2.getDb()
    const r = await db2.execute({ sql: 'SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations', args: [] })
    expect(Number(r.rows[0].v)).toBe(30)

    const rows = await db2.execute({ sql: 'SELECT COUNT(*) as n FROM event_threads', args: [] })
    expect(Number(rows.rows[0].n)).toBe(1)
  })

  it('v24 重建 agent_action:老 CHECK 库保留历史动作并允许面板编辑类型', async () => {
    const file = path.join(dir, 'agent-action-v24.db')
    const { getDb } = await loadDb(file)
    const db = await getDb()
    await db.execute({
      sql: "INSERT INTO agent_action (id, type, payload_json, status, created_at, user_id) VALUES ('old-1', 'save_memory', '{}', 'proposed', '2026-01-01T00:00:00Z', 7)",
      args: [],
    })
    // 还原 v14 时期的旧 CHECK 并抹掉 v24 记录，模拟升级前老库
    await db.executeMultiple(`
      ALTER TABLE agent_action RENAME TO agent_action_keep;
      CREATE TABLE agent_action (
        id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT,
        type TEXT NOT NULL CHECK (type IN ('watch_event','create_task','pin_project','save_memory')),
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected','expired','failed')),
        result_json TEXT, error_message TEXT, created_at TEXT NOT NULL, expires_at TEXT, resolved_at TEXT,
        user_id INTEGER
      );
      INSERT INTO agent_action
        (id, session_id, turn_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at, user_id)
        SELECT id, session_id, turn_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at, user_id
        FROM agent_action_keep;
      DROP TABLE agent_action_keep;
      DELETE FROM schema_migrations WHERE version >= 24;
    `)
    await db.close()

    const mod2 = await loadDb(file)
    const db2 = await mod2.getDb()
    const version = await db2.execute({ sql: 'SELECT MAX(version) AS v FROM schema_migrations', args: [] })
    expect(Number(version.rows[0].v)).toBe(30)

    const kept = await db2.execute({ sql: "SELECT user_id FROM agent_action WHERE id = 'old-1'", args: [] })
    expect(kept.rows).toHaveLength(1)
    expect(Number(kept.rows[0].user_id)).toBe(7)
    // 重建后新类型可写入，两个索引都回来了
    await db2.execute({
      sql: "INSERT INTO agent_action (id, type, payload_json, status, created_at) VALUES ('new-1', 'watchlist_add', '{}', 'proposed', '2026-01-01T00:00:00Z')",
      args: [],
    })
    const indexes = await db2.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_action'",
      args: [],
    })
    const names = indexes.rows.map((r) => String(r.name))
    expect(names).toContain('idx_agent_action_status')
    expect(names).toContain('idx_agent_action_user')
    await db2.close?.()
  })

  it('v24 已完成但索引缺失时，重跑会补建索引', async () => {
    const file = path.join(dir, 'agent-action-v24-index.db')
    const { getDb } = await loadDb(file)
    const db = await getDb()
    await db.execute('DROP INDEX idx_agent_action_status')
    await db.execute('DROP INDEX idx_agent_action_user')
    await db.execute('DELETE FROM schema_migrations WHERE version >= 24')
    await db.close()

    const mod2 = await loadDb(file)
    const db2 = await mod2.getDb()
    const indexes = await db2.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_action'",
      args: [],
    })
    const names = indexes.rows.map((r) => String(r.name))
    expect(names).toContain('idx_agent_action_status')
    expect(names).toContain('idx_agent_action_user')
    await db2.close?.()
  })

  it('agent_action 缺失时 v24 会重建表，而不是静默跳过', async () => {
    const file = path.join(dir, 'agent-action-v24-missing.db')
    const { getDb } = await loadDb(file)
    const db = await getDb()
    await db.execute('DROP TABLE agent_action')
    await db.execute('DELETE FROM schema_migrations WHERE version >= 24')
    await db.close()

    const mod2 = await loadDb(file)
    const db2 = await mod2.getDb()
    await db2.execute({
      sql: "INSERT INTO agent_action (id, type, payload_json, status, created_at) VALUES ('re-1', 'watchlist_add', '{}', 'proposed', '2026-01-01T00:00:00Z')",
      args: [],
    })
    const rows = await db2.execute({ sql: 'SELECT COUNT(*) AS n FROM agent_action', args: [] })
    expect(Number(rows.rows[0].n)).toBe(1)
    const indexes = await db2.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_action'",
      args: [],
    })
    expect(indexes.rows.map((r) => String(r.name))).toEqual(
      expect.arrayContaining(['idx_agent_action_status', 'idx_agent_action_user']),
    )
    await db2.close?.()
  })

  it('v25 建巡检/值守表并扩围动作 CHECK，老动作与索引保留', async () => {
    const file = path.join(dir, 'research-desk-v25.db')
    const { getDb } = await loadDb(file)
    const db = await getDb()
    await db.execute({
      sql: "INSERT INTO agent_action (id, type, payload_json, status, created_at) VALUES ('keep-1', 'watchlist_add', '{}', 'proposed', '2026-01-01T00:00:00Z')",
      args: [],
    })
    // 还原 v24 完成态：CHECK 只有旧九类，三张新表缺失，版本记录回退到 24。
    await db.executeMultiple(`
      ALTER TABLE agent_action RENAME TO agent_action_keep;
      CREATE TABLE agent_action (
        id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT,
        type TEXT NOT NULL CHECK (type IN ('watch_event','create_task','pin_project','save_memory','watchlist_add','watchlist_remove','watchlist_note','thesis_update','journal_update')),
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected','expired','failed')),
        result_json TEXT, error_message TEXT, created_at TEXT NOT NULL, expires_at TEXT, resolved_at TEXT,
        user_id INTEGER
      );
      INSERT INTO agent_action
        (id, session_id, turn_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at, user_id)
        SELECT id, session_id, turn_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at, user_id
        FROM agent_action_keep;
      DROP TABLE agent_action_keep;
      DROP TABLE IF EXISTS thesis_audit;
      DROP TABLE IF EXISTS research_watch;
      DROP TABLE IF EXISTS research_watch_hit;
      -- v26 已记录时只删 25 会让迁移器认为整条链都跑过；必须从 25 起重放。
      DELETE FROM schema_migrations WHERE version >= 25;
    `)
    await db.close()

    const mod2 = await loadDb(file)
    const db2 = await mod2.getDb()
    const version = await db2.execute({ sql: 'SELECT MAX(version) AS v FROM schema_migrations', args: [] })
    expect(Number(version.rows[0].v)).toBe(30)

    const kept = await db2.execute({ sql: "SELECT type FROM agent_action WHERE id = 'keep-1'", args: [] })
    expect(kept.rows[0]?.type).toBe('watchlist_add')
    await db2.execute({
      sql: "INSERT INTO agent_action (id, type, payload_json, status, created_at) VALUES ('watch-1', 'research_watch_add', '{}', 'proposed', '2026-01-01T00:00:00Z')",
      args: [],
    })
    const tables = await db2.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('thesis_audit','research_watch','research_watch_hit')",
      args: [],
    })
    expect(tables.rows.map((row) => String(row.name)).sort()).toEqual([
      'research_watch',
      'research_watch_hit',
      'thesis_audit',
    ])
    const indexes = await db2.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_action'",
      args: [],
    })
    expect(indexes.rows.map((row) => String(row.name))).toEqual(
      expect.arrayContaining(['idx_agent_action_status', 'idx_agent_action_user']),
    )
    await db2.close?.()
  })

  it('v26 研究任务：补计划列、回填 approved_at，并把 research_play_add 扩进动作 CHECK', async () => {
    const file = path.join(dir, 'research-play-v26.db')
    const { getDb } = await loadDb(file)
    const db = await getDb()
    await db.execute({
      sql: `INSERT INTO desk_investigations
              (id, lane, status, trigger_reason, question, budget_json, dedupe_key, created_at)
            VALUES ('old-inv', 'interactive', 'succeeded', '旧深挖', '问题', '{}', 'old-key', '2026-01-01T00:00:00Z')`,
      args: [],
    })
    await db.execute({
      sql: "INSERT INTO agent_action (id, type, payload_json, status, created_at, user_id) VALUES ('keep-1', 'research_watch_add', '{}', 'proposed', '2026-01-01T00:00:00Z', 7)",
      args: [],
    })
    // 还原 v25 完成态：动作 CHECK 无 research_play_add，调查表无计划四列。
    await db.executeMultiple(`
      ALTER TABLE agent_action RENAME TO agent_action_keep;
      CREATE TABLE agent_action (
        id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT,
        type TEXT NOT NULL CHECK (type IN ('watch_event','create_task','pin_project','save_memory','watchlist_add','watchlist_remove','watchlist_note','thesis_update','journal_update','research_watch_add','research_watch_remove')),
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','rejected','expired','failed')),
        result_json TEXT, error_message TEXT, created_at TEXT NOT NULL, expires_at TEXT, resolved_at TEXT,
        user_id INTEGER
      );
      INSERT INTO agent_action
        (id, session_id, turn_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at, user_id)
        SELECT id, session_id, turn_id, type, payload_json, status, result_json, error_message, created_at, expires_at, resolved_at, user_id
        FROM agent_action_keep;
      DROP TABLE agent_action_keep;
      DROP TABLE desk_investigations;
      CREATE TABLE desk_investigations (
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
      INSERT INTO desk_investigations
        (id, alert_id, judgment_id, session_id, lane, status, trigger_reason, question, budget_json,
         progress, steps_used, tokens_used, cost_micros, conclusion, confidence, evidence_strength,
         feedback, error_message, dedupe_key, created_at, started_at, finished_at, heartbeat_at)
      VALUES
        ('old-inv', NULL, NULL, NULL, 'interactive', 'succeeded', '旧深挖', '问题', '{}',
         100, 2, 0, 0, NULL, NULL, NULL, NULL, NULL, 'old-key', '2026-01-01T00:00:00Z', NULL, NULL, NULL);
      CREATE INDEX IF NOT EXISTS idx_investigations_status ON desk_investigations(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_investigations_alert ON desk_investigations(alert_id);
      DELETE FROM schema_migrations WHERE version >= 26;
    `)
    await db.close()

    const mod2 = await loadDb(file)
    const db2 = await mod2.getDb()
    const version = await db2.execute({ sql: 'SELECT MAX(version) AS v FROM schema_migrations', args: [] })
    expect(Number(version.rows[0].v)).toBe(30)

    const cols = await db2.execute({ sql: 'PRAGMA table_info(desk_investigations)', args: [] })
    const colNames = cols.rows.map((row) => String(row.name))
    for (const name of ['symbol_code', 'industry', 'plan_json', 'approved_at']) {
      expect(colNames).toContain(name)
    }
    // 旧调查没有计划：升级即视为已确认，不能因新增确认门而失效。
    const backfilled = await db2.execute({
      sql: "SELECT approved_at, created_at FROM desk_investigations WHERE id = 'old-inv'",
      args: [],
    })
    expect(backfilled.rows[0].approved_at).toBe('2026-01-01T00:00:00Z')
    expect(backfilled.rows[0].created_at).toBe('2026-01-01T00:00:00Z')

    const kept = await db2.execute({ sql: "SELECT user_id FROM agent_action WHERE id = 'keep-1'", args: [] })
    expect(Number(kept.rows[0].user_id)).toBe(7)
    await db2.execute({
      sql: "INSERT INTO agent_action (id, type, payload_json, status, created_at) VALUES ('play-1', 'research_play_add', '{}', 'proposed', '2026-01-01T00:00:00Z')",
      args: [],
    })
    await expect(db2.execute({
      sql: "INSERT INTO agent_action (id, type, payload_json, status, created_at) VALUES ('bad-1', 'unknown_type', '{}', 'proposed', '2026-01-01T00:00:00Z')",
      args: [],
    })).rejects.toThrow(/CHECK/i)

    const actionIndexes = await db2.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_action'",
      args: [],
    })
    expect(actionIndexes.rows.map((row) => String(row.name))).toEqual(
      expect.arrayContaining(['idx_agent_action_status', 'idx_agent_action_user']),
    )
    const invIndex = await db2.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_investigations_symbol'",
      args: [],
    })
    expect(invIndex.rows).toHaveLength(1)
    await db2.close?.()
  })

  it('v28 双 token 认证：三张表缺失时重跑迁移会补齐', async () => {
    const file = path.join(dir, 'dual-token-v28.db')
    const { getDb } = await loadDb(file)
    const db = await getDb()
    await db.executeMultiple(`
      DROP TABLE IF EXISTS app_refresh_token;
      DROP TABLE IF EXISTS app_auth_session;
      DROP TABLE IF EXISTS app_auth_config;
      DELETE FROM schema_migrations WHERE version >= 28;
    `)
    await db.close()

    const mod2 = await loadDb(file)
    const db2 = await mod2.getDb()
    const tables = await db2.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('app_auth_session','app_refresh_token','app_auth_config')",
      args: [],
    })
    expect(tables.rows.map((row) => String(row.name)).sort()).toEqual([
      'app_auth_config',
      'app_auth_session',
      'app_refresh_token',
    ])
    const version = await db2.execute({ sql: 'SELECT MAX(version) AS v FROM schema_migrations', args: [] })
    expect(Number(version.rows[0].v)).toBe(30)
    await db2.close?.()
  })

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
