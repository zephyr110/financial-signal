# 收盘手记运行手册

个人、非公开的 A 股投研驾驶舱：本地优先的 SQLite/libSQL（可切换 Turso），不连接券商、不产生真实委托，所有结论不构成投资建议。模拟盘使用虚拟资金——用户在页面确认授权后，由投资顾问 agent 在预设风控内自动制定计划并模拟成交。

## 页面与入口

一级导航 5 项（`lib/nav.ts`），原 9 项入口合并为页内视图或重定向：

| 分组 | 导航 | 路径 | 说明 |
|------|------|------|------|
| 日常 | 今日概览 | `/today` | 收盘简报；顶部可切到 `/` 新闻线索、`/analysis` 信号分析（含 `/signal/:id`、`/thread/:id`、`/analytics/value` 子页）、`/desk` 投研台 |
| 日常 | 投资顾问 | `/paper` | 模拟盘概览与授权/暂停/恢复/重置；`/paper/agent` 复盘计划、决策、成交与事后正确率 |
| 日常 | 自选持仓 | `/watchlist` | 自选与备注；`?tab=portfolio` 为持仓与暴露；`/stock/[code]` 单标的行情、公告与论点证据 |
| 系统 | 任务中心 | `/tasks` | 任务队列、进度、事件与失败原因 |
| 研究 | 研究助手 | `/agent` | 研究助手问答；`?tab=research` 为论点与日记 |

旧地址重定向（不丢查询参数）：

| 旧地址 | 去向 | 实现 |
|--------|------|------|
| `/portfolio` | `/watchlist?tab=portfolio`（保留 `?add=`） | `pages/portfolio.tsx` |
| `/research` | `/agent?tab=research`（保留 `?edit=`） | `pages/research.tsx` |

`/analysis`（信号分析）是「今日概览」下的第四个视图，与 `/today`、`/`、`/desk` 共用视图切换（`TodayTabs`）；其子页 `/signal/:id`、`/thread/:id`、`/analytics/value` 归入今日概览入口。全站页面级视图切换（今日概览四视图、研究助手两视图、自选/持仓两视图）统一为内容区页头左上（胶囊在上、一行说明文案在下）的全圆角胶囊（`components/cockpit/view-tabs.tsx`），不放进全局顶栏。

页面与 `/api/*`（含 `/api/paper/*`）全部经过 `proxy.ts` 登录校验；仅 `/api/cron/*` 作为公开前缀由 `CRON_SECRET` 鉴权，不新增其它公开前缀。收藏、通知 `deep_link` 若指向合并前的旧地址，会落到上面的重定向。

离线/PWA：`public/sw.js` 只缓存公开离线外壳与带 hash 的静态资源，拒绝拦截非 GET、跨源、`/api/`、`/_next/data/` 与页面导航；离线时页面导航回落到 `/offline.html`，不会回放缓存的页面或数据。离线状态下无法提交授权、暂停、恢复、重置等写操作（必须联网到 `/api/*`）。

## 投资顾问：授权、暂停、恢复、重置

所有写接口要求登录会话 + 同源（`Origin` 不匹配返回 403 `ORIGIN_MISMATCH`）；授权类操作还要求提交当前同意版本 `consentVersion`（`lib/paper/consent.ts` 的 `PAPER_CONSENT_VERSION`，现为 `paper-consent-v1`），版本不符返回 400「授权说明已更新，请刷新页面后重新确认」。

### 授权

- 入口：`/paper` 授权说明 → 勾选同意 → 选择风险档位（`standard` 标准 / `conservative` 保守）→ 确认。初始资金 ¥10,000–¥10,000,000（默认 ¥200,000），基准固定上证指数 `000001.SH`，协议与规则版本由服务端锁定（`policy_version` / `policy_hash`）。
- `POST /api/paper/experiments`：创建实验并同事务写入生效授权，返回 201 `{experiment, accounts, policyVersion, policyHash}`。同一库只允许一个未结束的实验，已有则 409「已有未结束的实验，请先暂停、重置或关闭」；请求体自带 `protocol` 返回 400「协议由服务端锁定，不能自带」；非法档位 400「风险档位只能是 standard 或 conservative」。
- `GET /api/paper/authorizations` → `{experimentId, status, authorization}`（最近一次授权，含已吊销）；`POST /api/paper/authorizations` 为已有实验续授权：进行中且同档位幂等返回原授权；换档位 400「更换风险档位需重置账户后重新授权」；已暂停 409「已暂停的实验请通过恢复入口重新授权」；已关闭 409「已关闭的实验不能授权」。
- 授权历史保存在 `paper_authorizations`（同一实验最多一条生效授权，由唯一部分索引约束；吊销只写 `revoked_at`，不删行）。

### 暂停

- 入口：`/paper` 状态条/操作区「暂停」→ 必须填写原因（最多 300 字）→ 确认。接口：`POST /api/paper/auto-trading/pause`，body `{reason}`；无原因 400「暂停必须填写原因」，超长 400「暂停原因最多 300 字」。
- 语义（单事务）：实验与账户置 `paused`；吊销生效中的授权；撤销 09:15 截止前仍为 `confirmed` 的委托并释放资金/持仓冻结；已过截止或已冻结的委托保持 `settlement_pending`，留待 16:20 结算；过期开放决策卡（保留已确认卡给在途委托结算）；写审计 `experiment.paused`。返回 `{experiment, accounts, canceledOrders, revokedAuthorizations}`。
- 暂停期间：估值、对账、结算、复盘与事后评估继续运行（`getPaperOperationalExperiment` 同时接受 `active` 与 `paused`）；新的规则/持仓决策卡、投资顾问计划、盘前影子执行因无生效授权而跳过（原因 `NO_AUTHORIZATION`）。
- 暂停不是 kill switch：暂停是用户主动停开新仓；kill switch 是风控/对账触发的强制停机（见下文「风控与账本重建」）。

### 恢复

- 入口：`/paper` 状态条/操作区「恢复」→ 重新确认授权说明 → 提交。接口：`POST /api/paper/auto-trading/resume`，body `{consentVersion}`。
- 只有 `planned` 或 `paused` 可以恢复，其它状态 409「只有未开始或已暂停的实验可以恢复」；已是 `active` 时原样返回（幂等）。账户 `paused → active`，吊销残留授权并插入新的生效授权，锁定原实验的 `policy_version` / `policy_hash`——恢复不能更换或放宽风险档位；写审计 `experiment.started`。返回 `{experiment, accounts}`。

### 重置

- 入口：`/paper`「重置」→ 二次确认面板：可选新风险档位（标准/保守）、新初始资金（¥10,000–¥10,000,000）、最新政策版本不同时可选「采用最新核心-卫星策略」→「确认重置并开新实验」。
- 接口：`POST /api/paper/experiments/:id/reset`，body `{name?, initialCashCents?, riskTier?, consentVersion, adoptLatestPolicy?}`。缺少实验 id 400「缺少实验 id」。
- 前置条件：只有 `active` 或 `paused` 可以重置（`closed` 返回 409「只有进行中或已暂停的实验可以重置」）；实验仍有 `confirmed` / `settlement_pending` 委托时 409「仍有未结束的委托，请先撤销或等待结算后再重置」——可先暂停（撤销未到截止的委托）并等待已冻结委托在 16:20 结算。
- 结果：旧实验与旧账户置 `closed`（只读保留，不删除任何历史）；过期开放卡；吊销旧授权；创建新实验（`reset_of` = 旧 id，generation = `reset_count + 1`，名称默认追加 `-v${generation+1}`）并写新生效授权；写审计 `experiment.reset` 与 `experiment.reset.created`。返回 200 `{previous, created: {experiment, accounts, policyVersion, policyHash}, openCardsExpired}`。
- 更换风险档位只能通过重置完成；续授权不能换档。

### 只读诊断与自动委托

- 只读接口（均在登录门卫之后）：`GET /api/paper/orders`、`/api/paper/positions`、`/api/paper/decisions`、`/api/paper/risk-events`、`/api/paper/data-health`、`/api/paper/agent/runs/:id`；`POST /api/paper/agent/run` 手动触发一次投资顾问计划。
- 面向用户的逐笔确认/撤销接口（原 `/api/paper/execute`、`/api/paper/cancel`）与实验启停接口（原 `/api/paper/experiments/:id/start`、`pause`）已删除。委托只由自动管线创建，用幂等键去重（投资顾问主账户 `agent:${decision.id}`、影子账户 `shadow:${cardId}`）；同一 `clientRequestId` / 幂等键重放返回原单，冲突返回 409。

## 模拟盘每日节奏

进程内调度器（`lib/cockpit/live-scheduler.ts`，30 秒 tick）按上海时间入队（`lib/cockpit/market-hours.ts` 的 `PAPER_STEPS` 与盘中检查点），幂等键 `live-paper:<type>:<date>`（盘中检查点带时段 `live-paper:paper_intraday:<date>:<slot>`）：

| 时间 | 任务 | 说明 |
|------|------|------|
| 08:30 | `paper_preopen_check` | 模拟盘盘前复核：停牌/ST/风险状态，影子账户执行触发卡 |
| 09:15 | `paper_cutoff` | 模拟盘截止冻结：确认委托转 `settlement_pending`，作废未确认决策卡 |
| 10:00 / 11:00 / 13:30 / 14:30 | `paper_intraday` | 投资顾问盘中交易检查点：读最新快照即时决策并按快照价成交（每个槽位只在本时段窗内入队） |
| 16:20 | `paper_settle` | 按官方开盘价结算，写成交与流水 |
| 16:20 | `paper_position_scan` | 持仓止损扫描，生成持仓卡 |
| 16:30 | `paper_reconcile` | 估值与账本对账 |
| 17:00 | `paper_review_daily` | 当日复盘 |
| 17:15 | `paper_evaluate_outcomes` | 决策卡 5/20/60 日结果评估 |
| 17:20 | `paper_agent_outcomes` | 投资顾问决策 1/5/20 日结果评估 |
| 17:30 | `paper_cards_next_day` | 规则引擎生成次日决策卡 |
| 17:35 | `paper_agent_plan` | 投资顾问 agent 制定次日计划 |
| 周六 10:00 起 | `paper_review_weekly` | 周复盘，幂等键按最近周六 |

- 补跑只补队列不补成交：09:15 之后入队的盘前任务会被影子执行拒绝（`PAST_CUTOFF`）。幂等键按当日（周复盘按周六），进程整天停机错过的步骤不会在次日自动补，需要时通过 `POST /api/cockpit/tasks` 带 `tradeDate` 手动入队。
- 投资顾问计划需要有效授权、交易日与行情数据，缺失时分别以 `NO_ACTIVE_EXPERIMENT` / `NO_AUTHORIZATION` / `NOT_TRADING_DAY` / `NO_MARKET_DATA` 跳过并记录在任务结果里。
- 影子账户只执行规则引擎候选卡并排除 `acard-%`；影子总资产长期停在初始资金表示规则引擎没给候选卡，不是故障。

## 风控与账本重建（`paper-rebuild`）

- 风控状态存于 `paper_risk_state`（`kill_switch`、`kill_reason`、`kill_since`、`missing_price_since`、`data_quality`、`release_after_date`）。对账偏差或重建偏差会置 `kill_switch = 1` 并阻断新买入；缺价/数据质量失败在当日对账通过后自动清除（仅当 `kill_switch = 0`）。
- 账本重建核对：从流水与持仓批次重算各账户现金、持仓与可用数量，与物化表比对。计算在事务内完成后回滚，不会「自动修复」被篡改的物化表。
- 用法：

```bash
pnpm paper-rebuild                              # 核对应用当前库
pnpm paper-rebuild --db ./news_archive.db --trade-date 2026-12-14 --json
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/paper-rebuild.mjs --help
```

  - 不带 `--db` 时沿用应用自身的库解析（`NEWS_DB_PATH` / `db-config.json` / 默认 `./news_archive.db`）；带 `--db` 时强制本地库后端指向该文件。
  - `--json` 时 stdout 只输出 JSON（日志走 stderr）。退出码：`0` 一致、`1` 有偏差、`2` 执行失败。
  - 有偏差账户的副作用：写风控事件（rule `ledger_rebuild`、severity `block`、action `kill_switch`、dataQuality `fail`）、置 `kill_switch = 1` / `kill_reason = 'LEDGER_MISMATCH'`、写审计（actor `paper-rebuild`、action `ledger.rebuild_mismatch`、entity `paper_account`、payload `{diffs, tradeDate}`）。
- 每月恢复演练会在备份副本上自动跑同一比对（见下文）。
- **kill switch 的解除**：当前版本没有页面或 API 解除入口。日常恢复路径是先看 `/api/paper/risk-events` 与 `paper_risk_events` 定位根因，修复后用备份恢复，或在 `/paper` 重置开新实验（旧实验与旧账户只读保留，新账户没有旧的 `paper_risk_state`）。确需原地解除时：停应用、先做备份、确认账本一致后人工改库 `UPDATE paper_risk_state SET kill_switch = 0, kill_reason = NULL, kill_since = NULL WHERE account_id = '<账户 id>'`，随后再跑一次 `pnpm paper-rebuild` 确认没有重新置位（账本仍有偏差会再次置 `LEDGER_MISMATCH`）。

## 备份、恢复演练与数据健康

运维步骤由同一个调度器在 18:05 / 18:10 之后入队（`opsStepsDue`），节假日照常，按日/按月幂等，错过当天可在之后的任意一天补跑：

| 任务 | 时间（上海） | 幂等键 | 说明 |
|------|--------------|--------|------|
| `db_backup` | 每日 18:05 起 | `live-ops:db_backup:<YYYY-MM-DD>` | 本地 SQLite 备份 + 脱敏 + 校验清单 |
| `db_restore_drill` | 每日 18:10 起检查，每月一次 | `live-ops:db_restore_drill:<YYYY-MM>` | 用最新备份做恢复演练（含账本重建比对） |

### 自动备份

- 仅本地 SQLite：`VACUUM INTO <库目录>/backups/backup-YYYYMMDDTHHMMSSmmmZ.db`（可用 `BACKUP_DIR` 覆盖目录）。Turso 云端返回跳过（`REMOTE_DB`，备份由 Turso 托管）；内存库跳过（`MEMORY_DB`）。
- 流程：生成副本 → 按设置键名删除密钥类 `app_settings`（匹配 `api_key|key|token|secret|password|auth|credential`）并 VACUUM → `PRAGMA integrity_check` 必须为 `ok` → 计算 sha256 与 schema 版本 → 文件 0600、目录 0700 → 写同名 `.json` 清单（`version`、`file`、`createdAt`、`reason`、`bytes`、`sha256`、`integrity`、`schemaVersion`、`redactedSettings`）→ 清理 30 天前的旧备份。
- 备份里不含被剔除的密钥类设置；从备份恢复后需在 设置 → 数据与存储 重新填写这些密钥。

### 恢复演练

- 取最新清单 → 复制到临时目录 → 依次校验：`checksum`（sha256 与清单一致）、`integrity`（`PRAGMA integrity_check`）、`schema`（备份 schema 版本不高于当前 `LATEST_SCHEMA_VERSION`）、`paper_rebuild`（在副本上跑账本重建比对，偏差详情 `N/M 个账户有偏差`），并记录最近一次对账状态。
- 结果写入 `app_settings` 的 `ops.restore_drill.last`；任务返回 `{ok, backup, checks, rebuild, latestReconciliation, durationMs}`。未通过时任务失败并报「恢复演练未通过：…」；没有可用备份时报「尚未生成数据库备份，无法演练」。

### 数据健康与 dead-man

- 调度器每 30 秒 tick 时写心跳 `ops.scheduler.heartbeat`（`app_settings`），超过 5 分钟未更新视为 `stale`；调度器未启用为 `disabled`。
- 结算 dead-man：工作日 16:40 后检查当日 `live-paper:paper_settle:<date>` 任务是否 `succeeded`；期望结算但未完成时生成通知（id `paper-deadman-settle:<date>`、kind `paper_settle_overdue`、severity `critical`、标题 `YYYY-MM-DD 模拟盘结算未完成`、`deepLink` 指向 `/tasks`），每天只查一次。
- 查看入口：设置 → 数据与存储 →「数据健康与备份」卡片（调用 `GET /api/paper/data-health`）：调度器心跳状态、当日 dead-man、备份数量/最新备份/最近演练/本月是否待演练、快照总数与最新、近 24 小时任务与最近失败、最近对账。卡片上的「立即备份」「运行恢复演练」会入队对应任务（`POST /api/cockpit/tasks`，`{type, params: {reason: 'manual', force: true}}`；`force` 让当天已成功的任务也能重新执行）。
- 接口返回不暴露数据库或备份目录的绝对路径；Turso/内存库在卡片上显示跳过原因。

### 手工恢复步骤

1. 停掉应用（dev server、桌面端或常驻进程），恢复期间不要有写入。
2. 在库目录的 `backups/` 选择目标 `.db` 与其 `.json` 清单，核对 `shasum -a 256 <备份文件>` 与清单里的 `sha256` 一致。
3. 把当前库改名留档（如 `news_archive.db.before-restore-<时间戳>`），删除同目录的 `news_archive.db-wal`、`news_archive.db-shm`（若存在），将备份文件复制为库文件名并保持 0600 权限。
4. 启动应用；运行 `pnpm paper-rebuild --db <库路径>` 确认退出码 0；到 设置 → 数据与存储 重新填写被剔除的密钥并查看数据健康卡片。
5. Turso 云端不在本地备份范围内，使用 Turso 平台自身的备份/恢复能力；本地演练状态不会反映云端备份。

## 配置

| 配置 | 方式 | 说明 |
|------|------|------|
| `TUSHARE_TOKEN` | 设置 → 数据与存储，或环境变量 | 应用内保存后立即失效本进程缓存；多进程部署最多 30 秒生效 |
| `CRON_SECRET` | 设置或环境变量 | 保护全部 `/api/cron/*`；桌面内置调度无需填写 |
| `LLM_API_KEY` 等 | 设置或环境变量 | 用于简报叙述、研究助手与投资顾问计划；未配置时走确定性降级，投资顾问计划以 `LLM_NOT_CONFIGURED` 跳过 |
| 数据库后端 | 设置 → 数据与存储（写入 `db-config.json`） | 默认本地 SQLite；切到 Turso 需填 URL/Token，保存后重启进程 |
| `DB_BACKEND` | 环境变量 | `local` / `turso`；覆盖并锁定设置页选择，Vercel 上只能是 `turso` |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | 环境变量 | 仅部署时配合 `DB_BACKEND=turso` 或 Vercel 使用；单独设置不生效 |
| `DB_CONFIG_PATH` | 环境变量 | 覆盖设置页存储选择文件的位置；默认与 `NEWS_DB_PATH` 同目录 |
| `BACKUP_DIR` | 环境变量 | 覆盖本地备份目录；默认是库文件同目录的 `backups/` |
| `NEWS_DB_PATH` | 环境变量 | 本地 SQLite 路径；也是 `paper-rebuild` 不带 `--db` 时的解析来源 |
| `COCKPIT_DEMO` | 环境变量 | 设为 `1` 时页面会播种示例数据，仅供本地演示 |
| `COCKPIT_LIVE_SCHEDULER` | 环境变量 | 设为 `0` 关闭进程内调度器（盘中抓取、模拟盘节奏、备份与演练、dead-man 都依赖它） |

存储后端解析顺序：显式 `DB_BACKEND` → Vercel → 设置页 → 本地文件。设置页凭据只落在 `db-config.json`（权限 0600、已 gitignore）；切换到 Turso 是独立空库，不会迁移本地数据。

## 数据保留与迁移说明

原则：删除入口、界面与执行路径，不删账本（规格 §3.3）。

- 保留页面：`/analysis`（信号分析）作为「今日概览」第四个视图恢复，含 `/analytics/value`、`/signal/[id]`、`/thread/[id]` 子页；`/portfolio`、`/research` 只保留重定向。
- 已删除接口与模块：`/api/paper/execute`、`/api/paper/cancel`、`/api/paper/experiments/[id]/start`、`/api/paper/experiments/[id]/pause`，以及旧的阶段门模块 `lib/paper/gates.ts`（含对应测试）。逐笔确认/撤销与手动启停不再可用。
- 旧管线数据仍保留，不物理删除：`news_archive`、`analysis_result`、`event_threads`、`backtest_result` 等旧管线数据表及其只读接口（`/api/analysis`、`/api/analytics/value`、`/api/signal/[id]`、`/api/thread/[id]`、`/api/backtest`）与旧 cron（`analyze`、`deep-analyze`、`event-threads`、`fetch-market`）仍在，由 `/analysis` 信号分析视图读取。
- 模拟盘旧实验与旧账户：关闭或重置后状态为 `closed`，账本、委托、决策卡、授权、审计全部只读保留；`paper_authorizations`、`paper_audit_log`（哈希链追加写）、`paper_risk_events` 都只增不删。迁移 v27 只新增 `paper_authorizations` 并给当时进行中的实验回填授权，不改写旧行。
- 现有账本不受影响：删除的接口原本只做用户手动逐笔操作，自动管线（规则引擎卡、投资顾问计划、影子账户）与结算路径不变。

## 示例数据隔离

- 示例数据统一带 `is_demo=1` / `demo-*` 标识，页面显示“示例”来源与演示徽标，不得当作真实行情。
- 一旦库内存在示例行情、概览或公告，Tushare 与官方来源接入会直接失败并提示换库（`assertNoDemoData`）。这是刻意的 fail-closed 设计，不要通过删标记绕过。
- 从演示切到真实数据：使用新的数据库文件（或清空库后重新迁移），不要在同一库中混写。

## 本地验证

```bash
pnpm test       # 全量 Vitest（排除嵌套 worktree：npx vitest run --exclude '**/.claude/**'）
pnpm typecheck  # tsc --noEmit
pnpm build      # 生产构建
pnpm paper-rebuild  # 账本重建核对：退出码 0 一致 / 1 有偏差 / 2 执行失败
```

模拟盘与运维专项验收：

```bash
npx vitest run tests/paper-acceptance.test.ts tests/paper-concurrency.test.ts \
  tests/paper-pit-audit.test.ts tests/ops-backup.test.ts tests/ops-rebuild.test.ts \
  tests/sw-safety.test.ts --exclude '**/.claude/**'
```

构建前若同一工作副本里有 dev server 在用 `.next`，先停掉或改用隔离副本，避免 `next build` 与 dev 共享构建目录。
