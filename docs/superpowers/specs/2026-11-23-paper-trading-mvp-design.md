# 虚拟投资经理 Agent 产品设计规格（模拟盘 v2）

- 日期：2026-12-14
- 状态：方案稿（仅设计，暂不编码）；取代 2026-11-23 初版《模拟盘 MVP 产品与技术规格》（原文见 git 历史）
- 冲突裁决：与 `README_CN.md` 冲突时以 README 为准；实现现状以 `lib/paper/*` 为准
- 关联文档：
  - 项目说明：`README_CN.md`
  - 《新手友好的 UI/UX 全面重构规格》：`docs/superpowers/specs/2026-11-23-beginner-ui-ux-redesign-design.md`
  - 《政策-行业影响分析引擎》：`docs/superpowers/specs/2026-07-25-policy-industry-analysis-engine.md`

---

## 0. 一句话定义

用户把一笔**虚拟本金**（默认 ¥20 万，可设 ¥1 万–¥1,000 万）**全权交给投资经理 agent**：每个交易日收盘后它基于本地行情、公告、新闻与研究档案生成次日操作计划（既给建议，也自行决定买卖），次日开盘在预设风控内自动生成纸面委托、按官方开盘价结算；每日对账并与**上证指数**对照，在 `/paper/agent` 复盘每日计划、决策依据、成交与事后正确率。另设只执行规则引擎候选卡的**影子账户**作为纯规则基线。全程模拟，不接券商、不碰真钱、不构成投资建议。

---

## 1. 定位与边界

### 1.1 产品是什么

**一个能自主交易、也能给建议的虚拟投资经理。**

- **给建议**：每日计划里的 `hold / avoid / reduce / exit` 结论、理由、证据、反证、证伪条件，就是给用户看的建议；`/today` 的收盘简报与市场判断提供背景。
- **自主决策**：`buy / add / reduce / exit` 由 agent 决定并在风控内自动执行，**不需要用户逐笔确认**。
- **可审计**：每一笔成交都能追到决策 → 快照 → 证据 → 政策版本 → 官方开盘价 → 费用 → 结算时间。
- **纯模拟**：只有虚拟账户，没有券商、没有实盘、没有通往实盘的阶段。

### 1.2 做 / 不做

**做：**

- 真实行情、真实公告、真实交易日历；虚拟现金与虚拟持仓。
- 本金可自定义（默认 ¥20 万，范围 ¥1 万–¥1,000 万），首次使用完成授权后自动交易。
- 收盘后生成投资经理计划；次日开盘在预设风控内自动转委托，收盘后用官方开盘价结算。
- 纸面账户、委托、成交、持仓、现金流水、每日净值、每日对账。
- 确定性风控（仓位、行业、回撤、数据质量等）与用户可随时按下的暂停总开关。
- 影子账户：只执行规则引擎给出的候选卡（排除 `acard-%`），作为纯规则基线。
- 每日净值与上证指数对照；`/paper/agent` 复盘每日计划、决策依据、成交与事后正确率。
- 所有判断可追溯到不可变快照、证据、规则版本。

**不做：**

- 不接券商、不发送真实委托、不管理真实资金、不提供任何通往实盘的阶段或接口。
- 不做盘中决策、盘中触发、分钟级自动交易、T+0。
- 不做限价单、止损单（开盘条件单是唯一的条件形态）；不做融资融券、卖空、杠杆、期权期货。
- 不提供用户逐笔确认、手动买卖、手动减仓、手动撤单入口；用户只有 授权 / 暂停 / 恢复 / 重置。
- LLM 不输出股数、金额、价格上限之外的数量字段，不绕过风控，不直接写委托与账本。
- 不承诺收益、不公开荐股、不做社区跟单与排行榜。
- 不把模拟结果包装成实盘业绩。

### 1.3 成功标准

1. **决策可解释**：每笔成交都能追到决策、快照、证据、政策版本、官方价格、费用、结算时间。
2. **用户能懂**：30 秒内看懂“投资经理今天做了什么、为什么、最坏亏多少、我现在要不要暂停”。
3. **账本可信**：仅追加事件可重建；每日对账四条恒等式成立；崩溃重放不重复成交。
4. **对照可信**：投资经理主账户、规则基线与上证指数三条线同口径、分账不混算。
5. **可评估**：决策按 T+1/5/20 事后评估方向正确率与超额；样本不足时只显示计数，不宣称“有效”。

---

## 2. 用户与核心场景

### 2.1 用户

- 有 A 股账户、缺少盯盘时间与系统研究流程的个人投资者；愿意把一个可审计的虚拟经理当作研究与执行的代理人。
- 使用方式：首次授权 1 分钟；每日盘后 5–10 分钟看计划与复盘；周末 20 分钟看周复盘。
- 设备：手机优先，桌面增强；本地数据优先，不依赖云服务。

### 2.2 核心任务（JTBD）

| 场景 | 用户想完成的事 | 产品要给出的答案 |
|---|---|---|
| 首次使用 | 把本金交给它，知道授权了什么 | 本金（¥1 万–¥1,000 万）、自动买卖与风控上限、随时可暂停、只模拟不接券商 |
| 盘后 | 今天经理做了什么，明天准备做什么？ | 今日成交、净值与上证对照、次日计划与理由、证据、反证、证伪条件 |
| 盘前 | 计划有没有被改了？ | 盘前复核结果：维持 / 降级 / 撤销及原因 |
| 任意时刻 | 今天怎么不买了？ | 无决策、被风控拦截、被降级、开盘条件未满足或缺价，逐条有原因码与文案 |
| 想停一下 | 我能接管或踩刹车吗？ | 一键暂停自动交易；恢复；重置（旧账保留只读）|
| 复盘 | 这套判断靠谱吗？ | `/paper/agent`：T+1/5/20 正确率、超额、回撤、按动作与信心分分组；对比规则基线与上证指数 |

### 2.3 用户权限边界

- 用户**不能**逐笔确认、手动下单、手动减仓、撤单、修改政策参数。
- 用户**可以**：设置本金并授权；暂停与恢复自动交易；重置账户；查看一切记录。
- 任何“系统建议”旁边必须有证据分与反证，不能只给结论。
- 术语第一次出现时给一句人话解释；详细解释放抽屉，不打断主任务。

---

## 3. 模块取舍：保留 / 合并 / 删除

### 3.1 模拟盘 · 投资经理

**保留（核心闭环）**

| 模块 | 职责 |
|---|---|
| 投资经理计划（17:35） | LLM 读快照与研究档案，产出市场观点 + 逐只决策；`buy/add` 生成 `acard-*` 执行卡 |
| 确定性执行链路 | 08:30 盘前复核 → 自动转委托与冻结 → 09:15 截止 → 16:20 官方开盘价结算 |
| 风控引擎 | 卡生成、自动转委托、结算三处检查；核心-卫星预算；回撤与 kill switch |
| 影子规则基线 | 只执行规则引擎候选卡（排除 `acard-%`），自动执行 | 
| 账本与对账 | 仅追加事件 + FIFO 批次；四条恒等式；幂等；审计 hash 链 |
| 数据管线 | Tushare 日线/日历/复权/涨跌停/停复牌/分红送转；PIT 快照；数据质量门 |
| 复盘与评估 | 每日/每周复盘；决策 T+1/5/20 事后评估；`/paper/agent` 战绩页 |
| `/paper` 总览 | 自动交易状态、今日计划、持仓、委托成交流水、净值三线对照 |
| 调度与运维 | 单 worker、任务超时、补跑边界、备份恢复、dead-man 告警 |

**合并 / 收敛**

| 原来 | 收敛为 |
|---|---|
| 决策卡 + agent 决策 | 统一为「决策卡」：`paper_agent_decisions` 为主记录，`buy/add` 生成 `acard-*` 执行卡 |
| `/paper/orders`、`/paper/decisions/[id]` 独立页 | 并入 `/paper` 页内分段与展开/抽屉，不设独立路由 |
| 多基准（全收益指数、中证 500、等权自选、现金） | 统一为**上证指数（000001.SH）**；净值图三线：投资经理 / 规则基线 / 上证指数（归一化） |
| 卡片详情 + 委托 + 成交查看 | `/paper` 看今日，`/paper/agent` 看复盘，顶栏互跳 |

**删除（冗余 / 与全权委托冲突）**

| 删除项 | 旧位置 | 为什么删 |
|---|---|---|
| 用户逐笔确认链路：确认按钮、忽略（`dismissed`）、手动 `execute`、确认截止 `TOO_LATE`、`triggered=等待确认` | 初版 §4.2–4.5、§6.5、§11.5 | README：账户全权交给投资经理，次日开盘自动成交 |
| “系统判断（影子）vs 我的执行”双轨、执行率、偏离原因（`not_confirmed` / `manual_delay` / `off_plan`） | 初版 §10.2–10.4 | 用户不执行，纪律维度不存在；影子改为规则引擎基线 |
| L0 回放 / L2 券商沙盒 / L3 小资金实盘 / L4 全自动 阶梯与阶段门评分 | 初版 §3、§10.7 | README 不接券商；无实盘目标，阶段门失去存在意义 |
| `BrokerSandboxGateway` / `LiveGateway` / 券商凭证字段 / 真实下单路径 | 初版 §11.2、§11.5 | 同上；只保留 `PaperGateway` |
| 实验协议、通过阈值、有效天数、重置谱系、阶段门 UI | 初版 §7.1、§10.6、§10.7、§12 | 简化为账户生命周期 + 重置；保留“样本不足不宣称有效”的统计纪律 |
| 手动纸面减仓 `off_plan`、手动撤单入口 | 初版 §9.3、§11.5 | 用户不干预交易；暂停与重置已覆盖用户控制需求 |
| 盘中延迟报价监测层、盘中只读监测、依赖盘中价的单日亏损拦截 | 初版 §4.1、§5.1–5.2 | 模拟盘只按收盘后固定节奏运行，不需要盘中源 |
| 多基准与全收益指数口径、等权自选月度再平衡 | 初版 §8.7、§10.5 | 统一上证指数；价格指数须标注“不含股息” |
| `p_outperform`、Brier 校准 | 初版 §6.2、§10.5 | 没有可信校准源；改为按 `conviction` 分组的实测正确率 |
| 新手约束：必须进详情页确认、不允许自动加仓 | 初版 §2.3 | 与自主模型相反；改写为“看懂卡、会按暂停” |

### 3.2 全站信息架构：9 个导航入口 → 5 个

| 现入口 | 处置 | 归并到 |
|---|---|---|
| 今日 `/today`（+ 新闻线索 `/`） | 保留为主入口，吸收投研台视图 | 今日 |
| 投研台 `/desk` | 并入「今日」一页多视图（市场脉搏 / 行业判断 / 风险预警 / 外盘） | 今日 |
| 自选 `/watchlist`（含 `/stock/*`）+ 持仓 `/portfolio` | 合并为一页两 tab | 自选与持仓 |
| 模拟盘 `/paper`、`/paper/agent` | 保留，导航名改为「投资经理」 | 投资经理 |
| 研究助手 `/agent` + 研究笔记 `/research` | 合并为一页两 tab（问答为主，论点/日记/项目为区块） | 研究 |
| 信号分析 `/analysis`（含 `/signal/*`、`/thread/*`、`/analytics/value`） | **删除**：旧新闻管线，与收盘简报/投资判断/研究助手重叠 | — |
| 任务中心 `/tasks` | 保留（系统） | 任务中心 |

**新导航：** 日常 = 今日 / 投资经理 / 自选与持仓；研究 = 研究；系统 = 任务中心。移动底栏同序 5 项。

### 3.3 删除判断的底线

- 数据不删：旧管线、旧实验、旧账户的历史数据只读保留，不物理删除。
- 删除的是**入口、界面与执行路径**，不是账本。
- 每删一项须在 PR 说明与规格里写清楚：删了什么、旧数据在哪看、是否影响现有账本。

---

## 4. 每日运行闭环

### 4.1 时间表（Asia/Shanghai，交易日）

| 时间 | 任务 | 产出 | 失败时 |
|---|---|---|---|
| 前一日 17:30 | 规则引擎候选卡（`paper_cards_next_day`） | 影子基线的输入卡（非 `acard-*`） | 失败可见；不补造 |
| 前一日 17:35 | 投资经理计划（`paper_agent_plan`，LLM） | 市场观点 + 逐只决策；`buy/add` 生成 `acard-*` 卡 | 重试 2 次后标记 `failed`；不补造 |
| 08:30 | 盘前复核（`paper_preopen_check`） | 隔夜外盘、公告、新闻、日历、数据质量；只降级/撤销已有卡，**不新增买入**；通过复核的可执行卡自动转委托并冻结 | 标记降级；关键数据缺失则冻结当日新委托 |
| 09:15 | 截止冻结（`paper_cutoff`） | 已转委托进入 `settlement_pending`；未转委托的卡 `expired` |
| 16:10 | 官方日线入库 | 日线、涨跌停价、成交额、停复牌、复权因子 | 缺数据则当日结算挂起 `MISSING_PRICE` |
| 16:20 | 结算（`paper_settle`）+ 持仓扫描 | 官方开盘价结算主账户委托；影子账户执行规则引擎候选卡；持仓风险扫描 | 缺开盘价不成交；不用盘中价替代 |
| 16:30 | 对账与净值（`paper_reconcile`） | 四条恒等式、净值、上证指数基准、风险状态 | 不平触发 kill switch |
| 17:00 | 每日复盘（`paper_review_daily`） | 成交、净值、对账、风险、持仓、次日待办 |
| 17:15 | 规则卡结果评估（`paper_evaluate_outcomes`） | 到期规则卡结果 |
| 17:20 | 投资经理决策评估（`paper_agent_outcomes`） | 决策 T+1/5/20 事后结果 |
| 周六 10:00 | 周度复盘（`paper_review_weekly`） |

**关键时点：**

- Tushare 日线 16:00 后才稳定；任何成交不得早于 16:10。
- 16:20 结算成交价取目标交易日官方日线 `open`；`trade_time` 记 `09:25`（集合竞价时点），`settled_at` 为实际结算时间，`price_basis='official_daily_open'`。
- 16:20 前 UI 显示“已生成委托，待收盘确认”，不显示“已成交”。
- 缺官方开盘价：委托转 `expired(MISSING_PRICE)`；账户进入 `MISSING_PRICE` 风险状态（禁止新买入），直到数据补全并人工确认；不冻结已有持仓的估值展示。
- 休市日：不生成计划、不结算、不估值；页面显示“今日休市”。

### 4.2 决策节奏

**T 日收盘后决策，T+1 日开盘成交。**

- 17:35 生成计划，`as_of` 为生成时刻，只使用 T 日已发布官方数据与当时可见公告。
- 08:30 只复核，不新增买入；通过复核的执行卡自动转委托；09:15 后不再接受任何转委托或撤销。
- T+1 日 16:20 用 T+1 官方开盘价结算。
- 不做盘中决策；用户盘中记录的想法只进日志，不生成委托。

### 4.3 预先授权与暂停总开关

**首次使用（`/paper` 4 步引导）：** ① 设置本金（默认 ¥20 万，范围 ¥1 万–¥1,000 万）→ ② 授权说明（会自动买卖、风控硬上限、随时可暂停、纯模拟不接券商）→ ③ 选风险档位（标准 / 保守）→ ④ 确认授权并启动。

- 授权写入 `paper_authorizations`：账户、本金、风险档位、`policy_version` + `policy_hash`、授权文案版本、授权时间。
- 本金开始后不可修改；只能通过重置重设。
- 风险档位：标准 = `paper-v3` 默认值；保守 = 更紧的预设（§6.2），**只能收紧、不能放宽**。改档 = 新 `policy_version` + 重新授权 + 重置。

**用户可执行的全部操作：**

| 操作 | 入口 | 语义 |
|---|---|---|
| 暂停自动交易 | `/paper` 顶部总开关 | 停止生成新计划与新转委托；09:15 前未截止的委托撤销（`canceled`）；已进入 `settlement_pending` 的委托按开盘价照常结算；持仓保留，估值、对账、复盘继续 |
| 恢复自动交易 | 同上 | 校验当日数据质量与规则版本未漂移后恢复，从下一个计划周期（17:35）起生效 |
| 重置 | `/paper` 设置区（二次确认） | 旧账户 `closed` 只读 + 新开账户（可重设本金，重新授权）+ `reset_count + 1`；旧账本与复盘保留可查 |

- 授权在“账户 `active` 且未暂停”时生效；暂停或 closed 时自动失效（不自动恢复）。
- 暂停**不是** kill switch：暂停是用户主动总开关，可直接恢复；kill switch 由系统触发，必须人工解除（§6.4）。

### 4.4 卡片与委托状态

**卡片状态：**

| 状态 | 含义 | 新手文案 |
|---|---|---|
| `active` | 计划已生成，等待盘前复核与自动转委托 | “计划已生成，等待盘前复核” |
| `confirmed` | 已通过复核与风控并自动生成委托 | “已生成委托，待收盘确认” |
| `executed` | 已成交 | “已成交” |
| `invalidated` | 证伪条件触发 | “逻辑被证伪，已取消” |
| `expired` | 未转委托、缺价、开盘条件未满足或未成交 | “过期，不执行” |
| `canceled` | 盘前复核降级/撤销，或用户暂停 | “已撤销” |

（已删除：`triggered`、`dismissed`、`not_triggered`。）

**委托状态：** `confirmed` → `settlement_pending` → `filled` / `rejected` / `expired` / `trigger_not_met`；`confirmed` → `canceled`（仅 09:15 前，因盘前降级、撤销或暂停）。详见 §7.4。

### 4.5 补跑边界与默认动作

- 补跑只允许补：行情入库、估值、对账、复盘、结果评估。
- 补跑**绝不补造** 17:35 计划、08:30 转委托与成交；错过窗口的卡按 `expired` 处理。
- 缺日标记 `quality='gap'`；不把多天委托合并到一天结算。
- 没有可执行决策：明确显示“投资经理今天不操作”及原因（无信号、市场状态、数据质量、风险预算）。
- 决策被风控或数据拦截：显示具体规则、原因码与复核入口。
- 默认不操作；不追单、不补单。

---

## 5. 投资经理 Agent 与确定性引擎

### 5.1 分工

| 角色 | 负责 | 不负责 |
|---|---|---|
| 投资经理 Agent（LLM，17:35） | 读结构化快照与研究档案；给出市场观点；逐只决定 `action / conviction / thesis / evidence / counter_evidence / invalidation`、可接受的最高买入价（或最低卖出价）、可选止损价、减仓比例 | 不输出股数、金额、费用；不直接写委托、账本；不绕过风控；不新增证据表外的事实 |
| 确定性引擎 | 校验输出；计算仓位与最大亏损；施加核心-卫星、条数、信心门槛、市场闸门；生成 `acard-*` 卡；08:30 复核；转委托、冻结、结算；账本与对账 | 不改写 agent 的理由与证据；不发明决策 |
| 规则引擎（确定性规则） | 生成候选卡，**只供影子基线执行** | 不驱动主账户交易 |
| LLM 叙述（其他页面） | 简报、复盘摘要、研究助手问答 | 不参与成交判定 |

### 5.2 计划输入

- 当日 PIT 快照：股票池成分、每只标的 OHLCV、复权因子、涨跌停价、停牌状态、行业归属、ST 状态、元数据。
- 账户状态：净值、现金、持仓与可用股数、最近止损价、近期待执行委托。
- 研究档案：自选、研究论点、投资日记摘要（只读，不改决策字段）。
- 近期决策与证伪结果：最近若干日的决策、成交与事后评估。

### 5.3 计划输出（决策字段）

| 字段 | 说明 |
|---|---|
| `action` | `buy` / `add` / `reduce` / `exit` / `hold` / `avoid` |
| `conviction` | 0–100 自评信心分；**不是**涨跌概率；`< 50` 不允许买入 |
| `thesis` | ≤80 字，必须写出“因为…所以…” |
| `evidence` | 证据数组；至少 1 条政策/行业、1 条价格/量能，买入须有 ≥1 条反证 |
| `counter_evidence` | 反证；缺失时引擎补默认反证并标 `warn` |
| `invalidation` | 证伪条件；到期或触发必须复核 |
| `planned_price_cents` | 可接受的开盘条件价（买入上限 / 卖出下限）；引擎封顶为前收 × 1.02 |
| `stop_price_cents` | 数字止损价（买入可选）；缺失时按 `planned_price − 2 × ATR20` 兜底 |
| `reduce_pct` | 减仓比例（1–100，默认 50）；不足一手卖最小一手 |

模型不输出 `planned_qty` / `max_loss_cents` / 任何金额字段；这些一律由引擎计算。

### 5.4 确定性引擎校验与仓位

1. 标的必须在股票池内；未知标的、重复决策丢弃并标 `warn`。
2. 买入类（`buy` / `add`）依次检查：停牌/ST/退市（`DATA_BLOCKED`）→ 数据质量 fail（`DATA_QUALITY`）→ 市场闸门 risk-off（`MARKET_RISK_OFF`）→ `conviction < 50`（`CONVICTION_BELOW_POLICY`）→ 缺收盘价/ATR（`MISSING_PRICE_OR_ATR`）→ 仓位为 0（`NO_SIZE`）。
3. 仓位由 `sizePositionCents` 计算：单票上限（主账户取 `min(20%, 卫星单票 6%)`）、单笔最大亏损 2%、按整手向下取整。
4. 卖出类：未持仓 `NOT_HELD`；`exit` 清可用股数；`reduce` 按比例向下取整到整手，不足一手卖最小一手。
5. 条数与预算：每日新开仓上限 1 只（`MAX_NEW_POSITIONS`）；每日委托上限 3 笔（`MAX_DAILY_ORDERS`）；核心-卫星总预算 30%，买单按 `conviction` 从高到低缩量或跳过（`SLEEVE_FULL`）。
6. 被跳过的决策**保留**并记 `status='skipped'` 与原因码，复盘时能看到“想做但没让做”。
7. 同一输入 + 同一政策版本 = 同一引擎输出；政策参数只存 `paper_policy_versions`。

### 5.5 规则引擎候选卡（影子基线专用）

- 确定性规则：市场闸门 → 行业强度 → 个股趋势/量能/流动性 → 证据门槛 → 波动率仓位 → 止损/证伪 → 持仓覆盖。
- 产出普通决策卡（`id` 不带 `acard-` 前缀），只被影子账户执行；主账户**不执行**规则引擎候选卡。
- 影子账户执行范围：`stance='candidate' AND status='active' AND id NOT LIKE 'acard-%'`。

---

## 6. 风控

### 6.1 原则

- 风控是硬约束，不是提示；不通过就不生成委托。
- 风控在**卡生成（17:35 计划）、自动转委托（08:30）、收盘结算（16:20 fill）**三处都检查；任一失败即拦截。
- 无用户确认环节；但用户可随时暂停自动交易（§4.3）。
- 所有拦截可解释、可追溯、可复核；不允许静默降级；参数锁定在 `paper_policy_versions`。
- 风控数据不足时倾向于“不交易”，但不得因单只股票缺价就误停整个账户。

### 6.2 硬性规则（`paper-v3` 默认 = 标准档）

| 规则 | 默认阈值 | 保守档 | 动作 |
|---|---|---|---|
| 核心-卫星 | 卫星仓 ≤ 净值 30%（其余现金）；卫星内单票 ≤ 6%、单行业 ≤ 12%（仅主账户） | 卫星 20% / 单票 4% / 行业 8% | 缩量或跳过 |
| 单票上限 | 净值 20% | 10% | 拦截加仓 |
| 行业上限 | 净值 40% | 20% | 拦截加仓 |
| 最大持仓数 | 5 只 | 3 只 | 拦截新开仓 |
| 单日新开仓 | 1 只 | 1 只 | 拦截 |
| 单日委托数 | 3 笔 | 2 笔 | 拦截 |
| 现金缓冲 | 净值 5% | 10% | 拦截 |
| 单笔最大亏损 | 净值 2% | 1% | 卡阶段不出可执行卡；成交阶段超限 `RISK_GAP` |
| 单日亏损 | 净值 2% | 1% | 当日禁止新买入；不停估值/对账 |
| 组合回撤 | 峰值回撤 10% | 6% | kill switch：停止新买入与新计划，允许减仓，人工复核后恢复 |
| 流动性 | 20 日 ADV ≥ ¥5,000 万；持仓 ≤ ADV 5% | 同标准 | 拦截 |
| 一手可行性 | 一手金额 ≤ 单票上限 | 同标准 | 超过则只给观察 |
| 停牌 / ST / 退市 / 新股 | 排除 | 同标准 | 拦截 |
| T+1 | 当日买入不可卖 | 同标准 | 拦截 |
| 数据质量 | `fail` | 同标准 | 全局禁止交易 |
| 对账 | 日终不平衡 | 同标准 | kill switch |
| 信心门槛 | `conviction < 50` | `< 60` | 不执行买入 |

- 影子账户不适用核心-卫星预算，维持单票 20% / 行业 40% 的规则卡口径，保证纯规则基线可比。
- 保守档只收紧不放宽；用户不能自定义放宽到标准档之上。

### 6.3 持仓覆盖与证伪

- 投资经理计划每日覆盖所有持仓（`hold` / `reduce` / `exit`），不依赖行业是否入选。
- 买入卡带止损价；收盘价跌破最近止损价、标的变 ST/停牌 → 触发证伪复核，只允许减仓/退出。
- 持有后变 ST、停牌、退市：买入路径直接拦截；已有持仓保留并标注，不得假装已卖出。
- 规则引擎同样每日为持仓生成观察/谨慎/退出卡。

### 6.4 回撤、kill switch 与暂停

| 机制 | 触发 | 行为 | 解除 |
|---|---|---|---|
| 用户暂停 | 用户点击暂停 | 停新计划与新转委托；09:15 前未截止委托撤销；已冻结照常结算；持仓保留 | 用户点恢复；校验数据与规则版本 |
| `RISK_DRAWDOWN` | 峰值回撤超限 | 停止新买入与新计划，允许有数据的减仓；页面顶部横幅；通知任务中心 | 最早下一个交易日，用户填原因 + 完成一次复盘 + 数据恢复验证 |
| `DATA_QUALITY` | 关键数据全局不可用 | 全局禁止新交易 | 数据恢复并人工确认 |
| `LEDGER_MISMATCH` | 对账不平、重建不一致 | kill switch：停止所有新委托 | 人工复核修复后解除 |
| `MISSING_PRICE` | 单只标的缺价 | 只停该标的的新买入，已有持仓标 `stale` | 数据补全并人工确认 |

- kill switch 不得当日触发当日解除；不得自动解除；解除记录进审计日志。
- 暂停不等于“账户已清仓”：持仓、估值、对账、复盘照常运行。

### 6.5 错误分级

| 类型 | 触发 | 行为 | 是否停账户 |
|---|---|---|---|
| `MISSING_PRICE` | 缺某只标的官方价格/涨跌停/停牌状态 | 禁止该标的新买入；已有持仓标 `stale`；继续对账其他标的 | 否 |
| `DATA_QUALITY` | 关键数据全局不可用、规则版本不明 | 全局禁止新交易 | 是（交易层面） |
| `LEDGER_MISMATCH` | 对账恒等式不成立、重建不一致 | kill switch | 是 |
| `RISK_DRAWDOWN` | 回撤超限 | kill switch，禁止新买入；允许有数据的减仓 | 交易层面 |

### 6.6 风控事件

- 每条事件包含：规则、阈值、实际值、动作、相关订单/卡、时间、数据质量。
- 新手文案示例：“这笔买入会让白酒行业占到组合的 43%，超过 40% 上限，所以没有执行。”
- 事件不删除；误报也保留并标注。

---

## 7. 纸面账户与账本

### 7.1 账户、本金与影子基线

- 每个实验一个主账户 `paper-<experiment-id>`（`kind='user'`，语义：**投资经理主账户**）；一个影子账户 `shadow-<experiment-id>`（`kind='shadow'`，语义：**规则引擎基线**）。两者独立记账、同本金。
- 初始虚拟资金：用户可设，默认 ¥200,000，范围 ¥10,000–¥10,000,000；创建后不可改，重置可重设。
- 账户状态：`active` / `paused` / `closed`；`closed` 后只读。
- 主账户由投资经理 agent 自动交易；影子账户只执行规则引擎候选卡（排除 `acard-%`）。
- 现有 `portfolio_accounts` 继续服务“手动记录的真实持仓”；模拟盘页面明确区分“真实记录”和“模拟盘”，不混算。
- 重置 = 旧账户 `closed` 只读 + 新开账户（重新授权、可重设本金）+ 重新计时 + `reset_count + 1`；旧结果保留，不删除、不覆盖。
- 没有新账户记录，不得重置；不得用“清空数据”冒充重置。

### 7.2 账本原则

- 金额一律整数分；股数一律整数股；价格用分，禁止浮点累加。
- 账本采用**仅追加事件 + 税务批次为唯一真相**：现金、持仓、可用数量都可由事件与批次重建。
- 复式记账：每笔成交同时写现金流水、批次、持仓变动；任何时点满足：

```
现金余额 + 冻结现金 + 持仓市值 = 账户净值
期初资金 + 累计已实现盈亏 + 累计浮动盈亏 − 累计费用 − 累计税费 + 累计分红 = 期末净值
可用股数 + 冻结股数 = 总股数
现金 ≥ 0；总股数 ≥ 0；可用股数 ≥ 0
```

- 所有写操作带幂等键；同一请求重复提交只产生一笔成交。
- 账本只追加，不物理删除；冲正用反向流水。
- `paper_cash_entries`、`paper_fills`、`paper_lot_closes`、`paper_order_events`、`paper_nav`、`paper_snapshots`、`paper_audit_log` 禁止 `UPDATE`/`DELETE`，用 SQLite 触发器 `RAISE(ABORT)` 强制。
- `paper-rebuild`：从事件与批次重建现金、持仓、可用数量，并与物化表逐项比对；不一致即 `LEDGER_MISMATCH`。
- 每个交易日收盘后自动对账；对账失败触发 kill switch 并告警。

### 7.3 数据表

| 表 | 关键字段 / 说明 |
|---|---|
| `paper_experiments` | `id`, `name`, `policy_version`, `policy_hash`, `initial_cash_cents`, `benchmark_code`（默认 `000001.SH`）, `status`（`active`/`paused`/`closed`）, `started_at`, `ended_at`, `pause_reason`, `paused_at`, `reset_count` |
| `paper_authorizations` | **新增**：`id`, `experiment_id`, `account_id`, `principal_cents`, `risk_tier`（`standard`/`conservative`）, `policy_version`, `policy_hash`, `consent_version`, `granted_at`, `revoked_at` |
| `paper_accounts` | `id`, `experiment_id`, `kind`（`user`=投资经理主账户 / `shadow`=规则基线）, `initial_cash_cents`, `cash_cents`, `status`, `is_demo`, `created_at`, `closed_at` |
| `paper_snapshots` | 不可变 PIT 快照：`as_of`, `trade_date`, `universe_json`, `dataset_version`, `source_manifest_json`, `quality_json`, `facts_json`, `content_hash` |
| `paper_decision_cards` | 决策卡（§5.3 字段 + 状态 + `card_version`）；`acard-*` 为投资经理执行卡 |
| `paper_agent_runs` | `id`, `experiment_id`, `account_id`, `bars_date`, `plan_trade_date`, `trigger_source`, `status`, `model`, `prompt_version`, `input_json`, `raw_response`, `market_view`, `review`, `decisions_json`, `usage_json`, `error_code`, `error_message`, `UNIQUE(experiment_id, bars_date)` |
| `paper_agent_attempts` | 每次 LLM 尝试的原始响应、错误与用量 |
| `paper_agent_decisions` | `id`, `run_id`, `seq`, `symbol_code`, `action`, `conviction`, `thesis`, `evidence_json`, `counter_evidence_json`, `invalidation`, `planned_qty`, `planned_price_cents`, `stop_price_cents`, `position_qty_before`, `card_id`, `order_id`, `status`, `status_reason`, `decided_for_date` |
| `paper_agent_events` | 计划运行与决策事件流 |
| `paper_agent_outcomes` | 决策 T+1/5/20 事后结果：`entry_date`, `evaluate_date`, `entry_price_cents`, `end_price_cents`, `return_bp`, `benchmark_return_bp`, `alpha_bp`, `max_favorable_bp`, `max_adverse_bp`, `direction_hit`, `alpha_hit`, `invalidation_hit`, `data_quality` |
| `paper_decision_outcomes` | 规则卡到期评估（影子基线用） |
| `paper_orders` | `id`, `account_id`, `experiment_id`, `card_id`, `card_version`, `client_request_id`, `actor`（`user`=投资经理主账户 / `shadow`）, `code`, `side`, `qty`, `order_type`, `condition_op`, `trigger_price_cents`, `target_trade_date`, `status`, `reject_reason`, `submitted_at`, `cutoff_at`, `settled_at`；`UNIQUE(account_id, client_request_id)` |
| `paper_order_events` | `order_id`, `seq`, `from_status`, `to_status`, `reason_code`, `actor`, `payload_json`；`UNIQUE(order_id, seq)` |
| `paper_fills` | `order_id UNIQUE`, `account_id`, `trade_date`, `trade_time`, `settled_at`, `price_cents`, `qty`, `commission_cents`, `stamp_cents`, `transfer_cents`, `slippage_cents`, `price_basis`, `price_source_id`, `bar_fetched_at`, `bar_hash` |
| `paper_reservations` | 委托生成时冻结：`kind`（`cash`/`shares`）, `amount_cents`, `qty`, `status`（`active`/`consumed`/`released`） |
| `paper_tax_lots` | FIFO 批次：`open_fill_id`, `open_date`, `qty_opened`, `qty_remaining`, `cost_total_cents` |
| `paper_lot_closes` | 卖出分配：`lot_id`, `sell_fill_id`, `qty`, `proceeds_cents`, `cost_cents`, `realized_pnl_cents`, `holding_days`, `dividend_tax_cents` |
| `paper_cash_entries` | `account_id`, `trade_date`, `kind`, `amount_cents`, `ref_type`, `ref_id`, `balance_after_cents`；`UNIQUE(ref_type, ref_id, kind)` |
| `paper_positions` | `account_id`, `code`, `total_shares`, `available_shares`, `frozen_shares`, `avg_cost_cents`；物化表，以批次为准 |
| `paper_nav` | `account_id`, `trade_date`, `cash_cents`, `market_value_cents`, `total_equity_cents`, `daily_return`, `drawdown`, `benchmark_json`, `quality`；`UNIQUE(account_id, trade_date)` |
| `paper_risk_events` / `paper_risk_state` | 风控事件；当前风险状态（`kill_switch`, `kill_reason`, `missing_price_since`, `data_quality`） |
| `paper_reconciliations` / `paper_reviews` | 每日对账报告；日/周复盘 |
| `paper_policy_versions` | `id`, `effective_from`, `config_json`, `hash`, `note` |
| `paper_corporate_actions` / `paper_dividend_entitlements` | 分红送转；股权登记日受益记录 |
| `paper_audit_log` | `actor`, `action`, `target_type`, `target_id`, `request_hash`, `task_id`, `before_json`, `after_json`, `prev_hash`, `hash` |

**约束与索引：**

- 所有金额/股数字段 `CHECK (>= 0)`；`qty > 0`；`price_cents > 0`。
- `paper_orders.status` 与 `paper_decision_cards.status` 用 `CHECK` 限定枚举。
- 索引：`paper_orders(account_id, target_trade_date, status)`、`paper_fills(account_id, trade_date)`、`paper_cash_entries(account_id, trade_date)`、`paper_tax_lots(account_id, code, open_date)`。
- 外键全部启用（`PRAGMA foreign_keys = ON`）；删除父行一律禁止，用状态关闭。
- 迁移使用事务；迁移前自动备份。

### 7.4 订单状态机

```
confirmed → settlement_pending → filled
                              ↘ rejected
                              ↘ expired
                              ↘ trigger_not_met
confirmed → canceled（仅 09:15 截止前：盘前降级/撤销/暂停）
```

| 状态 | 含义 | 允许的下一状态 |
|---|---|---|
| `confirmed` | 已通过复核与风控并**自动生成**委托，已冻结资金/股数 | `settlement_pending` / `canceled` |
| `settlement_pending` | 09:15 截止后冻结，等待 16:20 结算 | `filled` / `rejected` / `expired` / `trigger_not_met` |
| `filled` | 已按官方开盘价成交 | 终态 |
| `rejected` | 风控/停牌/涨跌停/数据质量/风险缺口 | 终态 |
| `expired` | 缺价或未能在目标日结算 | 终态 |
| `trigger_not_met` | 开盘条件单未满足 | 终态 |
| `canceled` | 09:15 前因盘前降级、撤销或暂停取消 | 终态 |

- 所有状态变更使用条件 SQL：`UPDATE paper_orders SET status = ? WHERE id = ? AND status = ?`；影响行数为 0 即并发冲突，拒绝并记录。
- 每次状态变更必须同时写 `paper_order_events`，`seq` 从 1 递增；事件与状态更新在同一事务。
- 幂等：投资经理委托 `agent:${decision.id}`；影子委托 `shadow:${cardId}`；`client_request_id` 相同且请求体 hash 相同 → 返回同一订单，hash 不同 → 409 `IDEMPOTENCY_CONFLICT`。
- 成交写入以 `paper_fills.order_id UNIQUE` 兜底；重复结算插入失败即回滚，不重复记账。
- `TOO_LATE`：已过 09:15 截止时间，不再接受转委托或撤销。

**原因码（新手可读）：**

| 码 | 文案 |
|---|---|
| `RISK_POSITION_CAP` | 这只股票会超过单票上限 |
| `RISK_INDUSTRY_CAP` | 这个行业会超过行业上限 |
| `RISK_CASH` | 现金不够（含费用） |
| `RISK_DAILY_LOSS` | 今天亏损已达上限，暂停买入 |
| `RISK_DRAWDOWN` | 组合回撤触发暂停 |
| `RISK_T1` | 今天买的股票明天才能卖 |
| `RISK_GAP` | 按开盘价算，这笔会超过单笔最大亏损 |
| `LIMIT_UP` | 开盘涨停，买不到 |
| `LIMIT_DOWN` | 开盘跌停，卖不出 |
| `SUSPENDED` | 停牌，无法成交 |
| `MISSING_PRICE` | 缺少官方开盘价，今天不成交 |
| `DATA_QUALITY` | 数据质量不通过，暂停交易 |
| `TRIGGER_NOT_MET` | 开盘价没满足条件，委托作废 |
| `TOO_LATE` | 已过 09:15 截止时间 |
| `ODD_LOT` | 卖出零股必须一次卖完 |

**决策跳过原因（`paper_agent_decisions.status_reason`）：** `DATA_BLOCKED`、`DATA_QUALITY`、`MARKET_RISK_OFF`、`CONVICTION_BELOW_POLICY`、`MISSING_PRICE_OR_ATR`、`NO_SIZE`、`MAX_NEW_POSITIONS`、`MAX_DAILY_ORDERS`、`SLEEVE_FULL`、`NOT_HELD`。

---

## 8. 纸面撮合规则（A 股）

### 8.1 适用范围

- 股票池：用户自选 ∪ 系统候选 ∪ 当前持仓，最多 50 只；仅限沪深主板、创业板、科创板中规则可编码的标的。
- 排除：ST/*ST、退市整理、上市不足 60 个交易日、停牌、ADV 不足、北交所（首期不纳入）。
- 仅做多；不支持融资融券、卖空、杠杆、ETF、可转债、期权。
- 最小买入单位：主板/创业板 100 股整数倍；科创板 200 股起、1 股递增。卖出可卖零股，但零股必须一次卖完。

### 8.2 委托类型（只有两种）

| 类型 | 行为 | 说明 |
|---|---|---|
| `open_market` | 以目标日官方开盘价 + 滑点成交 | 常规执行 |
| `open_price_condition` | 开盘价满足 `condition_op` 才成交，否则 `TRIGGER_NOT_MET` | 投资经理决策与规则卡均以开盘条件单表达买入上限/卖出下限 |

**不支持：** 限价单、止损单、止盈单、盘中市价、任何依赖分钟线 high/low 的委托。条件单不是真实止损单；跳空、停牌、跌停可能让实际亏损超过计划最大亏损，UI 必须写清。

### 8.3 结算算法（16:20，按官方日线）

**通用前置检查：**

1. 目标交易日是交易日；账户未关闭；规则版本未漂移；账户未处于 kill switch（减仓除外）；已进入 `settlement_pending` 的委托不受随后暂停影响。
2. 官方日线已入库，且能取到 `open`、`limit_up`、`limit_down`、停牌状态；任一缺失 → `MISSING_PRICE`，不成交。
3. 停牌 → `SUSPENDED`。
4. 卡片状态仍为 `confirmed`，`card_version` 与委托一致；卡片未被证伪、降级、撤销。
5. 数据质量非 `fail`。

**买入：**

1. 若 `open >= limit_up` → `LIMIT_UP`，不成交。
2. 条件单：若 `open > trigger_price_cents` → `TRIGGER_NOT_MET`。
3. 成交价 = `open × (1 + slippage)`，向上取整到分；不得超过涨停价；条件单不得超过 `trigger_price_cents`。
4. 数量按最小单位向下取整；若不足一手 → `rejected(RISK_CASH)`。
5. 费用 = 佣金 + 过户费；买入不收印花税。
6. 现金扣减 = 成交金额 + 费用；若不足以覆盖冻结额 → `RISK_CASH`。
7. 按实际成交价重算最大亏损：`(成交价 − 止损价) × 股数 + 费用`；超过单笔上限 → `RISK_GAP`，不成交。

**卖出：**

1. 若 `open <= limit_down` → `LIMIT_DOWN`，不成交。
2. 条件单：若 `open < trigger_price_cents` → `TRIGGER_NOT_MET`。
3. 成交价 = `open × (1 − slippage)`，向下取整到分；不得低于跌停价；条件单不得低于 `trigger_price_cents`。
4. 只能卖 `available_shares`；零股必须一次卖完，否则 `ODD_LOT`。
5. 费用 = 佣金 + 印花税 + 过户费；按 FIFO 批次计算已实现盈亏与红利税。

**成交时点：** `trade_time` 记 `09:25`（集合竞价时点），`settled_at` 为 16:20 实际结算时间，`price_basis='official_daily_open'`。UI 在结算前显示“已生成委托，待收盘确认”。

**同事务写入：** 成交、现金流水、批次、批次平仓、持仓物化、冻结释放、订单事件、卡片状态、审计日志必须在同一事务内完成；任一步失败全部回滚。

### 8.4 费用（默认，可配置）

| 费用 | 默认 | 方向 | 说明 |
|---|---|---|---|
| 佣金 | 成交额 × 0.025%，最低 ¥5 | 买/卖 | 可配置 |
| 印花税 | 成交额 × 0.05% | 卖 | 按现行税率；政策变化时更新版本 |
| 过户费 | 成交额 × 0.001% | 买/卖 | 沪深统一口径 |
| 滑点 | 成交价 × 0.05% | 买/卖 | 买入加、卖出减 |

- 所有费用按分取整，规则写入 `paper_policy_versions`；费用假设保守，宁可高估成本。
- 每次费率变化新建版本，历史成交不重算。

### 8.5 T+1、冻结与可用数量

- 可用数量由批次派生：`open_date < trade_date` 的批次 `qty_remaining` 之和为可卖数量；当日买入批次不可卖。
- **委托生成时冻结**：买入冻结现金（含费用缓冲）；卖出冻结股数。冻结写入 `paper_reservations`。
- 成交时同事务扣减并释放冻结；拒绝/撤销/过期时释放冻结。
- 不得用“修改 `available_shares`”代替冻结；所有冻结必须有对应 reservation 记录。
- 卖出所得现金当日可用于买入（A 股资金 T+0 可用）；模拟盘不涉及提现。

### 8.6 停牌、涨跌停、公司行动

- **停牌**：不撮合；已有委托 `rejected(SUSPENDED)` 或 `expired`；持仓按最近收盘价估值并标 `stale`。
- **涨跌停**：按板块/ST/新股规则取当日涨跌停价；不得统一按 10%。开盘触及涨停的买单不成交，开盘触及跌停的卖单不成交；不模拟排队。
- **分红**：股权登记日按批次记录受益（`paper_dividend_entitlements`）；派息日现金入账（税前）；卖出时按批次持有期代扣红利税（≤1 个月 20%，1 个月–1 年 10%，>1 年 0），税率写入政策版本。未实现批次或税率未知时，不得默认按 0 税率高估收益；至少按 10% 保守预扣并在复盘标注。
- **送转/拆股**：按比例调整各批次 `qty_opened` / `qty_remaining`，`cost_total_cents` 保持不变；零股向下取整，差额按除权参考价折现金补偿并写流水。
- **卖出成本**：按 FIFO 从最早未平批次扣减，`paper_lot_closes` 记录每笔已实现盈亏、持有天数、代扣红利税；胜率、盈亏比、利润因子均以此为准，不用移动平均成本倒推。
- **配股/增发/合并**：MVP 不自动处理；标记 `unhandled_corporate_action`，暂停该标的新委托，要求人工复核后记账。
- **退市**：标记 `delisted`；停止新委托；持仓按最后可得价格估值并标 `stale`，在复盘中要求人工确认减值，不伪造退出价。
- **持有后变 ST/停牌**：不再生成买入/加仓卡；只允许减仓或退出。

### 8.7 估值与基准

- 持仓市值 = Σ(`qty_remaining` + 冻结股数) × 最新收盘价；缺价时不计入市值，列入 `missing_codes`，不得按 0 计算。
- 账户净值 = 现金 + 冻结现金 + 持仓市值。
- 当日收益 = 当日净值 / 前一日净值 − 1；无前一日净值时为空，不填 0。
- **基准：上证指数（`000001.SH`）**，默认且唯一；与投资经理净值、规则基线同图归一化对比。
- 上证指数是价格指数、不含股息：页面必须标注“基准为价格指数，未叠加股息”，不得把股息算成 alpha。
- 复权：估值用未复权价 + 公司行动；绩效用复权净值。两套口径不得混用。

---

## 9. 数据架构

### 9.1 两层数据，各司其职

| 层 | 内容 | 用途 | 能否触发成交 |
|---|---|---|---|
| 权威事实层 | 交易所公告、巨潮公告、证监会政策、Tushare 日线/日历/复权因子/分红送转、交易所涨跌停价、停复牌 | 决策、结算、估值、对账 | 是（仅收盘后已发布数据） |
| 研究叙述层 | 新闻、LLM 归纳、行业分析、情景解释 | 证据补充、人话解释、研究助手 | **否**（不能单独成为买入理由） |

- 已删除盘中监测层（延迟报价）：模拟盘只按收盘后固定节奏运行。
- 决策和成交只认权威事实层；新闻只能作为证据之一，不能单独触发交易。
- 任何一层缺失都要在卡片和页面显式标注，不允许用另一层“补一个看起来合理的数”。

### 9.2 数据源清单

| 数据 | 首选来源 | 层级 | 频率 | 备注 |
|---|---|---|---|---|
| 交易日历 | Tushare `trade_cal` | T1 | 每日 | 覆盖未来 370 天；不足则 `fail` |
| A 股日线（未复权） | Tushare `daily` | T1 | 每日 16:10 | 结算与估值用未复权价 |
| 复权因子 | Tushare `adj_factor` | T1 | 每日 | 绩效与回测用复权价；禁止硬编码为 1 |
| 每日指标（换手、量比、市值） | Tushare `daily_basic` | T1 | 每日 | 流动性过滤 |
| 涨跌停价 | 交易所公开数据 / Tushare `stk_limit` | T0/T1 | 每日 | 按板块与 ST 状态取；缺失即 `fail`，不默认 10% |
| 停复牌 | Tushare `suspend_d` / 交易所公告 | T1/T0 | 每日 | 停牌不成交 |
| 分红送转 | Tushare `dividend` / 交易所公告 | T1/T0 | 事件驱动 | 登记日、除权除息日、派息日都要保存 |
| 股票基本信息 | Tushare `stock_basic` / 交易所 | T1 | 每周 | 板块、上市日、退市日、ST 状态 |
| 公告 | 上交所、深交所、巨潮 | T0 | 每 10 分钟游标拉取 | 标题、链接、发布时间、原文 hash |
| 政策 | 证监会、央行、统计局、发改委 | T0 | 事件驱动 | 原文链接与发布时间 |
| 新闻 | 财联社、新浪 7×24、华尔街见闻 | 研究层 | 事件驱动 | 只作证据，不作成交依据 |
| 隔夜外盘 | CBOE 延迟 | 研究层 | 每日 | 只作背景 |

- 免费源不等于可自由再分发；只做个人本地研究，不对外提供数据 API、不转售、不公开展示原始行情。
- 每个源在 `source_registry` 记录 `terms_url`、启用状态、最近成功时间、连续失败次数、限流参数；被封/限流时宁停用并显示降级，不绕过限制。

### 9.3 标的元数据与股票池

| 表 | 关键字段 | 说明 |
|---|---|---|
| `symbol_meta` / `paper_symbol_meta` | `code`, `board`, `is_st`, `list_date`, `delist_date`, `limit_rule_version`, `industry`, `effective_from/to` | SCD2 历史；状态变化新增行 |
| `limit_price_daily` | `trade_date`, `code`, `limit_up_cents`, `limit_down_cents`, `source_id` | 每日涨跌停价；未知不默认 10% |
| `paper_universe` | `experiment_id`, `as_of`, `code`, `source`, `reason`, `added_at`, `removed_at` | 股票池成分快照；决策只认当时成分 |

- 最多 50 只：用户自选 ∪ 系统候选 ∪ 当前持仓（持仓必须纳入，否则无法生成退出卡）。
- 每个标的必须能取到板块、ST 状态、上市日、涨跌停规则；任一未知，该标的当日 `DATA_QUALITY fail`，不生成卡、不成交。
- 用户手动加入的标的也要经过同一套质量门。

### 9.4 不可变快照（PIT）与前视审计

`paper_snapshots` 保存**决策实际使用的精确事实**：`snapshot_id`, `as_of`, `trade_date`, `universe_json`, `dataset_version`, `source_manifest_json`, `quality_json`, `facts_json`（每只相关标的 OHLCV、`adj_factor` 版本、涨跌停价及来源、停牌、行业、上市日、ST），`content_hash`, `created_at`。

**PIT 规则：**

- 只用 `published_at <= as_of` 的公告和新闻；`effective_at` 晚于决策时点的政策不得提前使用。
- 行情只用截至上一收盘已发布的数据。
- 财务数据用公告日，不用报告期。
- 股票池使用决策时点成分；退市股保留在历史库，不得为了“回测好看”删除样本。
- 每张卡保存 `snapshot_id`；快照不可修改，只能新建版本。
- `market_bars` 的 `ON CONFLICT DO UPDATE` 仅允许修正同一 `source_id` 的抓取错误并记录前后 hash；不同来源分行，不静默覆盖。

**前视审计（自动测试）：**

- 注入 `published_at` 晚于 `as_of` 的公告，决策结果不得变化。
- 注入未来 K 线，回测/评估结果不得变化。
- 修改快照生成之后的涨跌停价/停牌状态，历史成交与评估不得变化。
- 每次规则变更后重跑审计；审计失败阻止发布计划。

### 9.5 数据质量门

| 状态 | 含义 | 对决策/成交的影响 |
|---|---|---|
| `pass` | 关键数据齐全、时效达标、来源一致 | 正常 |
| `warn` | 非关键数据缺失或轻微延迟 | 可生成计划，但卡上必须显示警告 |
| `fail` | 关键数据缺失、过期、冲突、示例数据混入 | **禁止生成新卡、禁止成交**；显示原因与修复入口 |

- 关键数据（fail 级）：交易日历、目标股当日/前日行情、涨跌停价、停牌状态、标的元数据、账户现金、规则版本。
- 非关键数据（warn 级）：新闻、外盘、行业分类、部分公告。
- 时效阈值（可配置，默认）：日线交易日 16:10 前必须入库；公告尽力抓取并标注截止时间；不假装已覆盖。

### 9.6 示例数据隔离

- 延续 `assertNoDemoData`：库中存在示例数据时禁止接入真实行情；模拟盘不得在示例库上运行。
- `paper_accounts`、`paper_orders`、`paper_fills`、`paper_nav`、`paper_snapshots` 带 `is_demo` 标志；UI 固定显示“示例数据”水印。
- 测试夹具与生产数据分库；不得用“清空表”方式混用。

### 9.7 数据源适配器契约

```ts
interface SourceAdapter<T> {
  id: string                    // 与 source_registry.id 对应
  tier: 'T0' | 'T1' | 'research'
  schemaVersion: string
  license: { termsUrl: string; redistributable: false }
  rateLimit: { perMinute: number; burst: number }
  timeoutMs: number
  fetch(cursor: string | null): Promise<{ rows: T[]; nextCursor: string | null }>
}
```

- 进程级令牌桶 + 指数退避 + 抖动 + 熔断（连续失败 5 次暂停 30 分钟）。
- 每个适配器有离线夹具契约测试：字段、单位、时区、空值语义、分页游标。
- 任何适配器返回未知枚举/缺字段，直接 `DATA_QUALITY fail`，不猜默认值。

---

## 10. 复盘与评估

### 10.1 每日复盘

收盘后自动生成：① 今日是否有操作（如果没有：无决策 / 风控 / 降级 / 未成交 / 数据）；② 成交明细（买卖、官方开盘价、数量、费用、滑点、结算时间）；③ 净值变化、上证指数变化、超额；④ 对账结果（四条恒等式、缺失价格、异常）；⑤ 风险事件与拦截；⑥ 持仓变化、集中度、证伪条件状态；⑦ 明日待办（到期复核、触发条件、数据修复）。

### 10.2 每周复盘

- 周收益、相对上证超额、最大回撤、波动、成交次数、换手、费用拖累。
- 投资经理、规则基线、上证指数三线对照。
- 数据质量：缺失、延迟、冲突、修复情况。
- 下周关注：候选池、行业变化、政策日历。
- 事实陈述，不做人格化褒贬；评价只针对可核对的行为。

### 10.3 对照口径：投资经理 / 规则基线 / 上证指数

| 对象 | 谁做决定 | 执行范围 | 对照目的 |
|---|---|---|---|
| 主账户 `paper-<experiment>` | 投资经理 agent | 计划中通过全部风控的决策，自动执行 | 投资经理是否创造超额 |
| 影子账户 `shadow-<experiment>` | 规则引擎 | 只执行规则引擎候选卡（排除 `acard-%`），自动执行 | 纯规则基线 |
| 上证指数 `000001.SH` | — | 被动持有 | 市场基准 |

- 三条线分账、分曲线，不混算；两个账户同受涨跌停、停牌、T+1、费用约束，不允许“理想成交”。
- 影子账户长期空仓（净值 = 本金）表示规则引擎没有给出候选卡，属正常，不是故障；页面必须写明这一点。

### 10.4 决策结果评估

投资经理决策在 T+1 / T+5 / T+20 个交易日评估（`paper_agent_outcomes`）：

| 字段 | 说明 |
|---|---|
| `entry_price` | 已成交用成交价；未成交用入场日开盘价 |
| `return_bp` / `benchmark_return_bp` / `alpha_bp` | 区间收益、上证同期收益、超额（bp） |
| `max_favorable_bp` / `max_adverse_bp` | 期间最大有利/不利变动 |
| `direction_hit` | 方向是否正确（`buy/add` 看涨，`reduce/exit` 看跌；`hold/avoid` 不计方向样本） |
| `alpha_hit` | 方向对应的超额是否为正 |
| `invalidation_hit` | 是否触及止损价 |
| `data_quality` | `pending` / `pass` / `warn` / `fail` |

- 规则卡沿用 `paper_decision_outcomes`（5/20/60 日），用于影子基线。
- 未到期不伪造结果；缺数据标 `pending`。

### 10.5 指标与统计纪律

| 指标 | 定义 | 用途 |
|---|---|---|
| 累计收益 / 年化 | 期末净值 / 期初 − 1；不足 1 年标“未年化” | 总览 |
| 超额收益 | 组合收益 − 上证指数收益（价格口径，标注不含股息） | 核心 |
| 最大回撤、夏普、索提诺 | 日净值口径；无风险利率默认 0 并标注 | 风险 |
| 方向正确率 / 超额正确率 | 按 T+1/5/20 分别统计；按动作与信心分分组 | 决策层面 |
| 胜率 / 盈亏比 / 利润因子 | 平仓交易口径（FIFO 批次） | 交易层面 |
| 换手率 / 费用拖累 | 买卖金额、费用 / 平均净值 | 成本 |
| 集中度 | 前三大持仓权重、HHI | 风险 |
| 失效触发率 | 触及止损的买入决策 / 买入决策 | 证伪 |

**统计纪律：**

- 单个指标已评估样本 < 5 条：只显示计数，不显示百分比。
- 少于 120 个有效交易日、最后一张卡不满 60 日、或成交卡少于 30 张：不宣称“有效/跑赢”。
- 不挑时间段、不删亏损样本、不按结果调参数；所有版本保留。
- `conviction` 只作分组与展示，不当概率使用，不做 Brier 校准。

---

## 11. 技术架构

### 11.1 模块边界

```
数据接入层
  ├─ source adapters（Tushare / 交易所 / 巨潮 / 新闻）
  ├─ 数据质量检查
  ├─ 标的元数据与股票池
  └─ PIT 快照构建
        ↓
决策层
  ├─ 投资经理 Agent（LLM：市场观点 + 逐只决策，17:35）
  ├─ 规则引擎候选卡（确定性，17:30；只供影子基线）
  ├─ 确定性校验与仓位（sizePositionCents / 核心-卫星 / 条数）
  └─ 持仓覆盖与证伪
        ↓
风控层
  ├─ 卡生成级风控
  ├─ 自动转委托级风控（08:30）
  └─ 结算级风控（16:20）
        ↓
执行层
  ├─ ExecutionGateway（本期仅 PaperGateway）
  ├─ 纸面结算（官方开盘价）
  ├─ 影子基线（只执行规则引擎候选卡）
  └─ 账本（仅追加事件 + 税务批次）
        ↓
复盘层
  ├─ 每日对账（四条恒等式）
  ├─ 每日/每周复盘
  ├─ 决策结果评估（T+1/5/20 + 规则卡）
  └─ 指标与 /paper/agent 战绩
```

### 11.2 `ExecutionGateway` 接口（只实现 Paper）

```ts
interface ExecutionGateway {
  submit(order: PaperOrderInput): Promise<ExecutionResult>
  cancel(orderId: string): Promise<ExecutionResult>   // 仅系统在 09:15 前调用
  getOrder(orderId: string): Promise<OrderSnapshot>
  getFills(orderId: string): Promise<FillSnapshot[]>
  reconcile(date: string): Promise<ReconcileReport>
}
```

- 本期只有 `PaperGateway`；代码中不得出现任何券商 SDK、券商凭证字段或真实下单路径。
- 不再定义 `BrokerSandboxGateway` / `LiveGateway`。

### 11.3 部署拓扑

- 一台常开的自托管机器 + 单个 Node 进程 + 本地 SQLite；systemd（Linux）或 launchd（macOS）守护。
- Electron 与 PWA 作为客户端；不在客户端里跑纸面调度。
- 外部 dead-man 告警：每日 16:40 前未收到“结算完成”心跳，发送提醒。
- 备份与主库同机不同目录；可选外部磁盘，不上传云；本地数据优先。
- 观察期内不允许把调度器跑在会休眠的笔记本上；若必须，在数据健康页显示“休眠风险”。

### 11.4 调度与任务

| 任务 | 时间 | 说明 |
|---|---|---|
| `paper_preopen_check` | 08:30 | 盘前复核 + 自动转委托 |
| `paper_cutoff` | 09:15 | 截止冻结 |
| `paper_settle` | 16:20 | 官方开盘价结算 |
| `paper_position_scan` | 16:20 | 持仓覆盖与证伪 |
| `paper_reconcile` | 16:30 | 对账与净值 |
| `paper_review_daily` | 17:00 | 每日复盘 |
| `paper_evaluate_outcomes` | 17:15 | 规则卡到期评估 |
| `paper_agent_outcomes` | 17:20 | 投资经理决策 T+1/5/20 评估 |
| `paper_cards_next_day` | 17:30 | 规则引擎候选卡 |
| `paper_agent_plan` | 17:35 | 投资经理计划 |
| `paper_review_weekly` | 周六 10:00 | 周复盘 |

- 所有任务幂等；重跑不重复成交、不重复记账、不重复计划（`UNIQUE(experiment_id, bars_date)`）。
- 超时：数据类 10 分钟，对账类 5 分钟，LLM 计划 2 分钟；超时标记失败并释放租约。
- 租约重试不重复结算：`paper_fills.order_id UNIQUE` 兜底。
- 交易日历守卫：非交易日跳过，不生成空报告。
- 追赶器只补行情入库、估值、对账、复盘；绝不补造计划、转委托与成交。
- Web 无常驻调度时，页面明确提示“自动任务未运行”，并提供手动触发；不得假装已运行。

### 11.5 API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/paper/summary` | 账户概览、净值、今日计划、风险状态、自动交易状态 |
| POST | `/api/paper/authorizations` | 首次授权（本金、风险档位、policy hash）；新表 `paper_authorizations` |
| POST | `/api/paper/auto-trading/pause` | 暂停自动交易（原因可选） |
| POST | `/api/paper/auto-trading/resume` | 恢复自动交易（校验数据与规则版本） |
| GET | `/api/paper/decisions` | 决策卡列表（按日期/状态） |
| GET | `/api/paper/decisions/:id` | 卡片详情、证据、快照 |
| POST | `/api/paper/agent/run` | 手动触发计划生成 / 到期评估（受权限与幂等保护） |
| GET | `/api/paper/agent/runs/:id` | 单次计划运行详情 |
| GET | `/api/paper/orders` | 委托列表与状态 |
| GET | `/api/paper/positions` | 纸面持仓、可用数量、成本、冻结 |
| GET | `/api/paper/nav` | 净值序列、上证基准、规则基线、回撤 |
| GET | `/api/paper/reviews` | 日/周复盘 |
| GET | `/api/paper/risk-events` / `risk-state` | 风控事件 / kill switch、数据质量、缺价状态 |
| POST | `/api/paper/kill-switch` | 人工触发/解除（解除需原因；当日不可解除） |
| GET | `/api/paper/reconciliations` | 每日对账报告 |
| GET | `/api/paper/data-health` | 数据质量、快照、任务状态 |
| GET/POST | `/api/paper/experiments`、`/:id/reset` | 读取账户状态；重置（二次确认） |
| GET | `/api/paper/audit` | 审计日志（hash 链可校验） |

**已删除的接口：** 用户确认 `POST /api/paper/decisions/:id/execute`、忽略 `/dismiss`、手动撤单 `/orders/:id/cancel`、手动减仓 `/positions/:code/reduce`、实验 pause（并入 `auto-trading/pause`）。

**安全：**

- 所有 `/api/paper/*` 写接口校验 Origin/Referer + 登录 + CSRF。
- 会话 cookie `HttpOnly` + `Secure`；评估 `SameSite=Strict` 或双提交 CSRF token。
- 幂等语义：相同 key + 相同请求体 hash → 返回同一订单；hash 不同 → 409 `IDEMPOTENCY_CONFLICT`。
- 金额、股数、价格、卡版本服务端重新校验；不信任前端。
- 审计日志记录操作者、前后值、时间、`request_hash`、`task_id`、`card_id`、`order_id`，hash 链串联；不记录密钥。
- 不提供任何券商凭证字段；设置页不出现“接入券商”入口。
- 纸面数据不进入匿名分享；分享页不得引用纸面持仓、委托、成交、净值。

### 11.6 存储、迁移与备份

- 连接初始化：`PRAGMA journal_mode = WAL`、`PRAGMA busy_timeout = 5000`、`PRAGMA foreign_keys = ON`。
- 现有进程内串行化保留，但不能替代数据库约束；约束在 schema 层。
- 迁移包事务；迁移前自动备份；失败回滚到备份。
- 每日收盘后 `VACUUM INTO` 或 `.backup` 生成快照，`PRAGMA integrity_check` 并记录校验和；保留 30 天。
- 每月恢复演练：从备份恢复到临时目录，跑 `paper-rebuild` 与对账，结果记录在数据健康页。
- 备份默认排除/脱敏密钥；备份文件权限 0600。
- Service Worker 对 `/api/paper/*` 加 denylist：不缓存纸面接口；离线态只读，禁止提交写请求。

### 11.7 复用现有代码

| 现有 | 复用方式 |
|---|---|
| `AppShell` / `CockpitShell` | 页面外壳复用；导航收敛为 5 入口 |
| `lib/paper/agent.ts` | 投资经理计划 + 自动执行主体；继续使用 `PROMPT_VERSION` 与 `UNIQUE(experiment_id, bars_date)` |
| `lib/paper/risk.ts` / `policy.ts` | 风控与政策版本；核心-卫星仅主账户 |
| `lib/paper/jobs.ts` | 调度任务；`paper_agent_plan`、`paper_preopen_check`、`paper_shadow_execution` 等 |
| `lib/paper/ledger.ts` / `orders.ts` / `settlement.ts` / `repo.ts` | 账本、状态机、结算、对账 |
| `lib/paper/summary.ts` / `agent-stats.ts` | 总览与 `/paper/agent` 战绩聚合 |
| `lib/paper/gates.ts` | **退场**（随阶段门删除） |
| `fact_snapshots` | 保留；决策卡改用 `paper_snapshots` |
| `market_bars` | 结算用 `adjust_type='raw'`，绩效用复权；禁止静默覆盖历史 |
| `trading_calendar` | 复用；补齐未来 370 天 |
| `positions` / `portfolio_accounts` | 不复用于纸面账本；保持真实记录独立 |
| `theses` / `journal_entries` | 作为研究档案输入；纸面成交不直接写日志 |
| 任务队列 / `tasks` | 复用；新增任务类型、超时、租约防重 |
| `assertNoDemoData` | 复用 |
| `lib/cockpit/live-scheduler.ts` | 调整时点：08:30 / 09:15 / 16:20 / 16:30 / 17:00 / 17:15 / 17:20 / 17:30 / 17:35 |

---

## 12. 页面与信息架构

| 导航 | 路由 | 主任务 | 首屏必须回答 |
|---|---|---|---|
| 今日 | `/today`（+ `/`、`/desk` 合并视图） | 看今天市场与判断 | 市场为什么动、哪些行业转强/转弱、风险预警、外盘 |
| 投资经理 | `/paper` | 看经理今天做了什么、明天做什么 | 自动交易状态（运行/暂停）、净值与上证对照、今日计划、持仓、委托成交、三线净值图 |
| 投资经理 · 复盘 | `/paper/agent` | 看判断准不准 | T+1/5/20 正确率、超额、回撤、按动作与信心分分组、逐条决策依据与原始数据 |
| 自选与持仓 | `/watchlist` + `/portfolio`（一页两 tab） | 管自己的清单与真实持仓 | 自选、行业暴露、备注与真实记录 |
| 研究 | `/agent` + `/research`（一页两 tab） | 问答与研究沉淀 | 研究助手问答、研究论点、投资日记、项目与记忆 |
| 任务中心 | `/tasks` | 看任务与失败 | 任务状态、失败原因、重试入口 |

**点击路径与文案：**

- `/paper` 顶部固定状态条：`虚拟资金 · 不构成投资建议`、运行状态、净值、相对上证、暂停/恢复按钮。
- 决策卡首屏回答：做什么（买/卖/持有/回避）、为什么、证据与反证、最多亏多少、何时复核、是否被执行及原因；详情页内展开，不设独立路由。
- 首次进入 `/paper`：4 步引导（本金 → 授权与风控 → 风险档位 → 确认启动）；可跳过，设置里可重看。
- 已删除页面：`/paper/orders`、`/paper/decisions/[id]`、`/analysis`、`/signal/*`、`/thread/*`、`/analytics/value`；`/desk`、`/research` 保留为重定向/同页 tab。
- 任务中心、数据健康、设置走系统入口；任务失败在今日页顶部提示。

---

## 13. 分阶段交付与验收

### 13.1 P0（核心闭环，必须）

1. 授权与总开关：`paper_authorizations`、风险档位、暂停/恢复语义、重置。
2. 投资经理计划：17:35 每日计划、决策字段校验、确定性仓位与条数限制。
3. 自动转委托：08:30 盘前复核 → 自动转委托与冻结 → 09:15 截止；幂等 `agent:${decision.id}`。
4. 结算与账本：官方开盘价、费用、T+1、涨跌停、停牌、缺价挂起、对账、`paper-rebuild`。
5. 影子基线：只执行规则引擎候选卡（排除 `acard-%`）；`shadow:${cardId}`。
6. 复盘与评估：日/周复盘、T+1/5/20 决策评估、`/paper/agent` 战绩、样本纪律。
7. 页面：`/paper`、`/paper/agent`、首次授权引导。
8. 清理：删除逐笔确认残余入口与接口、阶段门 UI 与 `gates.ts`、多基准展示、手动减仓入口。
9. 数据管线：质量门、PIT 快照、前视审计、调度与补跑边界、备份恢复、dead-man 告警。

### 13.2 P1（核心运行后）

- 全站导航收敛：今日合并投研台；自选与持仓合并；研究助手与研究笔记合并；下线 `/analysis` 旧管线入口。
- 周复盘与月度恢复演练视图、数据健康页运维视图。
- 统计区间与置信区间（样本足够时）。

### 13.3 P2（以后再说）

- 盘中触发（分钟线）。
- 限价单 / 止损单（需真实盘中数据与更复杂撮合）。
- ETF / 可转债；多策略实验对比。
- 用户自定义风控参数（仅收紧）。

### 13.4 明确不做

- 真实下单、券商登录、资金划转、任何实盘阶段或网关。
- 盘中高频、T+0、融资融券、卖空、杠杆。
- 用户逐笔确认、手动交易、手动减仓、手动撤单。
- LLM 输出股数/金额或绕过风控直接下单。
- 社区、跟单、排行榜、收益承诺；公开分享决策卡、持仓、纸面结果。

### 13.5 验收标准

**功能：**

- [ ] 新建账户：本金可在 ¥1 万–¥1,000 万设置（默认 ¥20 万），现金流水平衡；未授权不能启动自动交易。
- [ ] 投资经理计划：覆盖所有持仓；`buy/add` 含 ≥1 条反证、证伪条件、止损价或 ATR 兜底；模型不输出股数。
- [ ] 确定性引擎按 §5.4 计算仓位并施加条数与核心-卫星上限；跳过决策保留原因码。
- [ ] 08:30 复核后自动转委托并冻结；无需用户确认；09:15 后转委托或撤销返回 `TOO_LATE`。
- [ ] 暂停：未截止委托撤销；已冻结照常结算；持仓保留；恢复后从下一周期生效。
- [ ] 16:20 用官方开盘价结算；成交价、费用、滑点、结算时间、价格来源可解释；结算前 UI 显示“已生成委托，待收盘确认”。
- [ ] 买入当日不可卖；涨停/跌停/停牌不成交；缺价 `MISSING_PRICE`；条件单未满足 `TRIGGER_NOT_MET`；超限 `RISK_GAP`。
- [ ] 影子账户只执行规则引擎候选卡（排除 `acard-%`）；与主账户分账、分曲线、同本金。
- [ ] 净值、上证指数基准（标注价格指数）、规则基线、超额、回撤、费用拖累可查看。
- [ ] 决策按 T+1/5/20 评估；未到期不伪造；样本不足只显示计数。
- [ ] 重置：旧账户只读、新账户重新授权、`reset_count + 1`；旧账可查。
- [ ] 日终对账四条恒等式成立；不平衡触发 kill switch；kill switch 只能人工解除。
- [ ] 示例数据与真实数据不混用；非交易日显示“休市”。

**数据与审计：**

- [ ] 每张卡绑定不可变快照；注入未来公告/K 线/涨跌停价不改变决策与评估。
- [ ] 幂等：重复提交只产生一笔成交；相同 key 不同 payload 返回 409。
- [ ] 审计 hash 链可校验；无任何券商 SDK 或真实下单路径；`adj_factor` 无硬编码。

**账本与可靠性：**

- [ ] 属性测试：随机买卖、分红、送转、费用事件后四条恒等式成立，无负现金、无负可用股数。
- [ ] 崩溃重放不重复成交；并发 execute/cancel 只有一个状态转移成功；`paper-rebuild` 与物化表一致。
- [ ] 备份、`integrity_check`、恢复演练通过；任务超时不重复结算；Service Worker 不缓存 `/api/paper/*`。

**可用性：**

- [ ] 新用户 30 秒内能说出“投资经理今天做了什么、为什么、我要不要暂停”。
- [ ] 一张决策卡首屏回答：做什么、为什么、最多亏多少、何时复核、是否执行及原因。
- [ ] 移动端单手可完成“看状态 → 看计划 → 暂停/恢复”。
- [ ] 不出现“夏普/索提诺”等词而不解释；拦截/失败都有“下一步怎么办”。

**性能：**

- [ ] 计划生成 ≤ 60 秒（缓存命中 ≤ 15 秒）；结算 ≤ 10 秒；对账 ≤ 30 秒；总览首屏 ≤ 2.5 秒。
- [ ] 单 Node 进程 + 本地 SQLite 连续运行 7 天无泄漏、无任务堆积；dead-man 心跳可告警。

---

## 14. 风险、默认值与开放问题

### 14.1 主要风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 用户误以为模拟结果能复制到实盘 | 行为风险 | 固定横幅、虚拟资金标识、无真实下单入口 |
| 用户以为“已授权”等于“不能停” | 信任风险 | 顶部常驻暂停开关；授权页写明随时可暂停 |
| 免费数据不稳定/封 IP | 计划与估值中断 | 多源降级、质量门、显式提示；不绕过限制 |
| 涨跌停/板块规则复杂 | 成交假设失真 | 规则表 + 测试夹具；未知不交易 |
| 公司行动遗漏 | 净值错误 | 每日检查、标记未处理、暂停该标的 |
| 小样本过度解读 | 误判“有效” | 统计纪律、样本门槛、不宣称有效 |
| LLM 幻觉或越权 | 错误决策 | 结构化输入输出、确定性引擎复核与仓位、LLM 不碰数量/金额、叙述只读 |
| LLM 计划失败或超时 | 当日无计划 | 重试 2 次、失败可见、不补造、不追单 |

### 14.2 默认值与已定结论

- 本金：默认 ¥20 万，范围 ¥1 万–¥1,000 万，可自定义；开始后不可改，重置可重设。（已定）
- 股票池：自选 ∪ 系统候选 ∪ 当前持仓，最多 50 只。（已定）
- 仅沪深主板/创业板/科创板；排除北交所、ST、退市整理、上市不足 60 日。
- 自动交易：首次授权后自动执行，无需逐笔确认；用户可暂停/恢复/重置。（已定）
- 风险档位：标准 / 保守；只收紧不放宽。（已定）
- 影子账户默认开启，只执行规则引擎候选卡；长期空仓 = 规则引擎无信号，属正常。（已定）
- 只做收盘后决策、次日开盘结算；不做盘中。（已定）
- 绩效主口径：扣费后相对上证指数（`000001.SH`，价格指数，标注不含股息）的超额。（已定）
- 风控参数修改：新 `policy_version` + 重新授权（改档需重置）。

### 14.3 仍待确认

1. 股票池是否允许用户手动加入任意 A 股，还是只允许系统候选 + 自选 + 持仓（建议后者）？
2. 红利税是否按持有期模拟（建议是；若不做必须显示“未扣红利税”）？
3. 保守档的具体阈值（§6.2 为建议值）与是否需要第三档“进取”（建议不做，标准即上限）？
4. 匿名分享页是否允许包含纸面结果（建议禁止）？

---

## 15. 关键不变量

1. **没有快照，不发计划。**
2. **没有触发条件与证伪条件，不发卡。**
3. **没有反证，不买。**
4. **没有数字止损（含 ATR 兜底），不生成买入卡。**
5. **没有有效授权且账户未暂停，不自动下单；未通过风控，不成交。**
6. **没有官方开盘价，不成交；不用盘中价替代。**
7. **09:15 后不转委托、不撤销、不改卡。**
8. **开盘条件不满足，不成交，不追单。**
9. **数据 fail，不交易；缺价只停该标的，不误停整个账户。**
10. **账本不平，不继续；账本可从事件重建。**
11. **主账户与影子账户不混算；影子只执行规则引擎候选卡（排除 `acard-%`）。**
12. **示例数据，不混真。**
13. **LLM 决定方向与理由，但不输出股数/金额、不绕过风控、不直接写委托或账本。**
14. **模拟盘没有任何真实下单路径。**
15. **没有新账户记录，不重置；旧账户只读保留。**
16. **暂停不等于清仓：持仓、估值、对账、复盘照常。**

---

## 16. 实施待办（todos）

> 状态：`[已有]` 代码已实现、`[需改]` 已有但需按本方案调整、`[新增]` 尚未实现、`[删除]` 待下线。
> 暂不编码；以下是排期与评审用的清单，按依赖顺序排列。

### 阶段 A：授权、总开关与删除项清理（先统一语义）

- [ ] **A1 `[新增]` 授权表与接口**：新增 `paper_authorizations`；`POST /api/paper/authorizations`；含本金、风险档位（`standard`/`conservative`）、`policy_version` + `policy_hash`、授权文案版本、授权时间；未授权不能启动自动交易。
- [ ] **A2 `[需改]` 暂停/恢复总开关**：`POST /api/paper/auto-trading/pause|resume`；暂停停新计划与新转委托、09:15 前撤销未截止委托、已冻结照常结算、持仓保留；恢复校验数据质量与规则版本；明确暂停期间 `confirmPaperOrder` 只拦新委托不拦持仓结算。
- [ ] **A3 `[新增]` 风险档位**：标准 = `paper-v3`；保守 = §6.2 收紧值；写入 `paper_policy_versions`；改档 = 新版本 + 重新授权 + 重置。
- [ ] **A4 `[删除]` 逐笔确认残余**：下线 `/paper` 的确认按钮、忽略/`dismiss`、手动撤单、手动减仓、状态 `triggered`/`dismissed`；删除接口 `POST /api/paper/decisions/:id/execute`、`/orders/:id/cancel`、`/positions/:code/reduce`；`paper_actions.tsx` 只保留暂停/恢复/重置。
- [ ] **A5 `[删除]` 阶段门与实验谱系**：下线阶段门卡片、实验谱系、协议/阈值/有效天数展示；`lib/paper/gates.ts` 退场；`paper_experiments` 保留 `policy_version`、`benchmark_code`、状态与重置计数。
- [ ] **A6 `[需改]` 基准统一为上证指数**：`benchmark_code='000001.SH'`；删除全收益/等权/现金基准展示与说明；净值图三线（投资经理 / 规则基线 / 上证指数）；标注价格指数不含股息。
- [ ] **A7 `[已有]` 本金自定义**：默认 ¥20 万、范围 ¥1 万–¥1,000 万的校验与元→分解析已实现；补充授权流程中的本金确认与重置重设文案。

### 阶段 B：投资经理计划与自动执行（核心闭环）

- [ ] **B1 `[需改]` 计划输出契约复核**：确认 `paper-agent-v6` 输出仅含 §5.3 字段；LLM 不输出股数/金额；缺反证时引擎补默认反证并标 `warn`；`conviction < 50` 不执行买入。
- [ ] **B2 `[已有]` 确定性校验与仓位**：`sizePositionCents`、单票/行业/持仓数/条数限制、核心-卫星预算、按 conviction 缩量、跳过原因码保留。
- [ ] **B3 `[需改]` 自动转委托**：08:30 盘前复核后对可执行决策自动转委托并冻结；09:15 截止；幂等键 `agent:${decision.id}`；`TOO_LATE` 仅用于迟到写入。
- [ ] **B4 `[已有]` 结算与账本**：官方开盘价、费用、T+1、涨跌停、停牌、缺价挂起、公司行动、对账四条恒等式、kill switch、`paper-rebuild`。
- [ ] **B5 `[已有]` 影子基线**：只执行规则引擎候选卡（排除 `acard-%`，`shadow:${cardId}`）；确认长期空仓在页面上有明确解释。
- [ ] **B6 `[需改]` 决策评估与样本纪律**：T+1/5/20 评估已实现；在聚合层加“已评估样本 < 5 只显示计数”的门槛；`hold/avoid` 不计方向样本的口径写入文案。
- [ ] **B7 `[已有]` 每日/每周复盘**：日复盘 7 项、周复盘与上证对照；确认复盘文案不再出现“我的执行/执行率”。

### 阶段 C：页面与信息架构收敛

- [ ] **C1 `[需改]` `/paper` 重构**：顶部状态条（虚拟资金、运行/暂停、净值、相对上证、暂停/恢复按钮）；今日计划、持仓、委托成交流水、三线净值图；决策详情页内展开。
- [ ] **C2 `[需改]` `/paper/agent` 复盘页**：保留 T+1/5/20 正确率、按动作与信心分分组、逐条决策依据；去掉阶段门与“实验协议”入口；导航名“投资经理”。
- [ ] **C3 `[新增]` 首次使用 4 步引导**：本金 → 授权与风控说明 → 风险档位 → 确认启动；可跳过，设置可重看。
- [ ] **C4 `[新增]` 今日合并投研台**：`/today` 吸收 `/desk` 视图（市场脉搏/行业判断/风险预警/外盘）；导航收敛为 5 入口。
- [ ] **C5 `[删除]` 下线旧新闻管线入口**：移除 `/analysis`、`/signal/*`、`/thread/*`、`/analytics/value` 导航与页面；历史数据只读保留。
- [ ] **C6 `[需改]` 自选与持仓合并**：`/watchlist` 与 `/portfolio` 合为一页两 tab；`/stock/*` 保留。
- [ ] **C7 `[需改]` 研究合并**：`/agent` 与 `/research` 合为一页两 tab（助手问答 + 论点/日记/项目）。
- [ ] **C8 `[需改]` 移动底栏**：今日 / 投资经理 / 自选与持仓 / 研究 / 任务中心。

### 阶段 D：数据、运维与验收

- [ ] **D1 `[已有]` 数据质量门、PIT 快照、前视审计**；确认删除盘中监测层后无残留依赖。
- [ ] **D2 `[已有]` 调度与补跑边界**：08:30 / 09:15 / 16:20 / 16:30 / 17:00 / 17:15 / 17:20 / 17:30 / 17:35 / 周六 10:00；超时与租约防重。
- [ ] **D3 `[已有]` 备份、恢复演练、dead-man 告警、审计 hash 链**；确认无任何券商 SDK/凭证/真实下单路径。
- [ ] **D4 `[新增]` 验收测试**：按 §13.5 补齐自动化测试（授权、暂停边界、自动转委托、三线对照、样本门槛、幂等与并发、账本属性）。
- [ ] **D5 `[新增]` 迁移与文档**：已删接口与页面的旧数据保留说明、运行手册更新（暂停/恢复/重置/授权）。
