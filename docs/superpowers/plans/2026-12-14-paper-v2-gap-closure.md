# 模拟盘 v2 缺口审查与收口计划（2026-12-14）

> 产品经理视角：对照设计规格 v2（PR #115 分支 `docs/paper-agent-autonomous-spec`）与已落地的模拟盘实现（PR #116 分支 `feat/paper-agent-v2`），逐项核对「授权—自动执行—风控—结算—运维—验收」闭环，找出未完成或未落地的缺口并收口。本计划不合并任何 PR，仅记录方案与落地结果。

## 审查口径

- 产品定位：模拟盘是**预先授权的自主投资经理**——用户完成一次授权后，系统每日自动计划、自动模拟成交、自动结算与复盘；用户随时可暂停/恢复/重置，而不是逐笔确认。
- 对照来源：规格 §3.2（授权与风险档位）、§3.3（数据保留底线）、§4.3/§4.5（暂停、恢复、重置）、§11.6（运行运维）、§12（页面与接口删减）、§13.5（对账与 kill switch）、§14.2/§14.3（验收测试）。
- 判定标准：界面有入口且语义与规格一致、接口有校验与审计、幂等与并发安全、测试可复现、文档可运维。

## 缺口清单与收口结果

### P0-1 授权 / 暂停 / 结算语义修复（#302）

**缺口**

- 暂停没有强制原因，不吊销授权、不撤销未冻结委托；恢复不等同重新授权，可能带着旧授权直接恢复。
- 重置没有拦截未结束委托；换风险档位、改本金没有完整校验；旧实验与旧账户关闭后授权没有收口。
- 结算范围与暂停态不一致；暂停后仍可确认新委托。

**收口**

- 暂停：`POST /api/paper/auto-trading/pause` 强制 `reason`（≤300 字），同事务置实验/账户 `paused`、吊销生效授权、撤销 09:15 前 `confirmed` 委托并释放冻结、保留已冻结委托待 16:20 结算、过期开放卡、写审计 `experiment.paused`。
- 恢复：`POST /api/paper/auto-trading/resume` 要求同意版本，吊销残留授权并新建绑定原实验 `policy_version`/`policy_hash` 的授权（不能借恢复换/放宽档位），写审计 `experiment.started`。
- 重置：`POST /api/paper/experiments/:id/reset` 仅允许 `active`/`paused`，存在 `confirmed`/`settlement_pending` 委托时 409；成功后旧实验/账户 `closed` 只读保留、开放卡过期、新实验 `reset_of` 旧 id 并原子创建新授权，审计 `experiment.reset` + `experiment.reset.created`。
- 界面：`components/paper/paper-actions.tsx` 暂停填原因、重置二次确认（选档位/本金/是否采用最新政策），状态条提供紧凑暂停/恢复。
- 测试：`tests/paper-acceptance.test.ts`、`tests/paper-concurrency.test.ts` 覆盖同源、同意版本、档位锁定、并发暂停/确认/撤销/结算与只读保留。

### P0-2 运维：备份、恢复演练、dead-man（#303）

**缺口**

- 规格要求「每日备份 + 完整性校验 + 恢复演练 + 结算超时告警」，此前没有任何落地物；没有备份脱敏与保留策略。
- 账本一致性无法独立复核，缺少 kill switch 的 CLI 触发入口。
- 调度器心跳不可观测，结算逾期没有告警。

**收口**

- `lib/ops/backup.ts`：`VACUUM INTO` 生成备份 → 删除密钥类 `app_settings` 并 VACUUM → `integrity_check` → sha256/schema 清单 → 0600/0700 → 30 天保留；Turso/内存库显式跳过（`REMOTE_DB`/`MEMORY_DB`）。
- `runRestoreDrill`：每月用最新备份副本校验 checksum / integrity / schema / 账本重建，结果存 `ops.restore_drill.last`。
- `lib/ops/rebuild.ts` + `scripts/paper-rebuild.mjs`（`pnpm paper-rebuild`）：重建比对，偏差账户置 `LEDGER_MISMATCH` kill switch、写风控事件与审计；退出码 0/1/2，`--json` 输出纯 JSON。
- `lib/ops/health.ts`：调度器心跳（5 分钟 stale 判定）、16:40 结算 dead-man（critical 通知去重、`/tasks` 深链）、`GET /api/paper/data-health`。
- 调度与 UI：`opsStepsDue` 每日 18:05 备份、18:10 起每月演练（幂等、可补跑）；设置 → 数据与存储新增「数据健康与备份」卡片，可手动触发备份/演练。
- 测试：`tests/ops-backup.test.ts`（备份脱敏/清单/保留期、演练四检与偏差检测、心跳与 dead-man）、`tests/ops-rebuild.test.ts`（比对、停机副作用、CLI 退出码与 `--json`）。

### P0-3 审计与验收测试补齐（#304）

**缺口**

- 规格 §14.2/§14.3 要求的验收项没有对应自动化证据：前视偏差（PIT）、Service Worker 离线安全、并发状态迁移、API 端到端验收。

**收口**

- `tests/paper-pit-audit.test.ts`：注入未来 K 线/新闻/停牌/ST/涨跌停/元数据，断言历史时点特征包、结算输入、agent 上下文与事后评估逐字段不变，并有推进时点的正对照。
- `tests/sw-safety.test.ts`：预缓存清单只含公开外壳；非 GET/跨源/`/api/`/`/_next/data/`/页面导航不被拦截；离线导航回落 `/offline.html`，绝不回放缓存页面；静态资源缓存策略与缓存清理。
- `tests/paper-concurrency.test.ts`：幂等键并发确认、并发撤销、撤销与结算竞争、确认与暂停并发、并发暂停、冻结后暂停仍可结算。
- `tests/paper-acceptance.test.ts`：授权/暂停/恢复/重置 API 的 Origin、同意版本、档位、状态机与只读保留验收。

### P0-4 文档迁移说明与运行手册（#305）

**缺口**

- 运行手册仍按旧 6 页 IA 编写，没有投资经理生命周期、备份/演练/dead-man、`paper-rebuild`、数据保留与迁移说明。
- README / README_CN 仍把 `/analysis` 当功能入口，且「不执行交易」的表述没有区分模拟盘。
- 已删页面的旧地址（收藏、通知 deep_link）没有重定向；导航 9→5 后的入口说明缺失。

**收口**

- 重写 `docs/cockpit-runbook.md`：5 项导航与旧地址重定向表；投资经理授权/暂停/恢复/重置的接口、错误文案与语义；每日节奏表与幂等键；风控与 `paper-rebuild`（含 kill switch 的人工解除边界）；自动备份/恢复演练/数据健康与 dead-man；手工恢复步骤；`BACKUP_DIR` 等配置；数据保留与迁移说明；模拟盘与运维专项验收命令。
- `next.config.js` 增加 `/analysis`、`/analytics/value`、`/signal/:id`、`/thread/:id` → `/today` 的临时重定向（`/portfolio`、`/research` 由页面重定向并保留查询参数）。
- README.md / README_CN.md：移除 `/analysis` 功能入口与旧按钮说明，合并 `/portfolio`、`/research` 描述到现行页面，补充模拟盘授权/暂停/恢复/重置与运维能力，澄清「不接券商、不执行实盘；模拟盘为虚拟资金」，去掉过时的测试数量。
- 迁移说明要点：删入口/界面/执行路径，不删账本；旧管线表与只读接口保留；旧实验与账户 `closed` 只读保留；`paper_authorizations` 只增不删；迁移 v27 只新增与回填授权。

## 验收与验证

- `./node_modules/.bin/tsc --noEmit` 通过。
- `npx vitest run --exclude '**/.claude/**'` 全量通过（含上列 6 个验收测试文件）。
- `pnpm paper-rebuild --help` 与 `--json`、退出码 0/1/2 在 `tests/ops-rebuild.test.ts` 中验证。
- 已知边界（不在本批 P0 范围）：kill switch 暂无页面/API 解除入口，按手册人工复核后处理或通过重置开新实验；Turso 云端备份由平台托管，本地不生成备份清单。

## 任务状态

- [x] #301 PM 缺口审查与方案
- [x] #302 P0 授权/暂停/结算语义修复
- [x] #303 P0 运维：备份/恢复演练/dead-man
- [x] #304 P0 审计与验收测试补齐
- [x] #305 P0 文档迁移说明与运行手册
