# 财经信号 · Financial Signal

[English](README.md) · [中文](README_CN.md)

面向个人投资者的 A 股投研驾驶舱：把官方披露、日线行情与隔夜外盘整理成每日市场判断、行业逐条结论、风险预警和可追溯证据的深挖结论。不接券商、不下真实委托；模拟盘只用虚拟资金做模拟成交，不构成投资建议。

仓库：[github.com/zephyr110/financial-signal](https://github.com/zephyr110/financial-signal)

![today](https://cdn.jsdelivr.net/gh/zephyr110/blog-img/1797418418794-__2026-12-16_18.52.05.png)

![key event](https://cdn.jsdelivr.net/gh/zephyr110/blog-img/1797418507569-__2026-12-16_18.51.51.png)

## 功能

- **今日概览（`/today`）** — 收盘简报：市场为什么动、哪些行业转强或转弱，以及驱动它们的新闻线索（内容区顶部可切换 `/` 新闻线索、`/analysis` 信号分析——行业热力、情感分布、事件线索、信号有效性回测与信号时间线，可深挖 `/signal/:id`、`/thread/:id` 与 `/analytics/value` 价值验证报告——以及 `/desk` 投研台视图：市场脉搏、按强度排序的行业判断、可一键深挖的预警与隔夜外盘行情）。
- **自选持仓（`/watchlist`，`?tab=portfolio` 为持仓）** — 股票代码、行业暴露和自己的备注；行业判断优先排列你实际持有的方向。`/portfolio` 重定向到持仓视图。
- **投资顾问（`/paper`、`/paper/agent`，模拟盘）** — 只用虚拟资金的模拟账户，由投资顾问 agent 自主打理。授权一次（选择标准或保守风险档位并确认授权说明；本金 ¥1 万–¥1,000 万，默认 ¥20 万）后，每个交易日收盘后生成计划，次日开盘及盘中检查点在预设风控内自动模拟成交，每日结算并与上证指数对照。暂停须填写原因，会吊销授权并撤销截止前的委托；恢复会在原政策版本下重新授权（不能换档位）；重置要求没有未结束委托，关闭当前实验（只读保留）并新建实验。影子账户只执行规则引擎给出的候选卡，作为纯规则基线；`/paper/agent` 复盘每日计划、决策依据、成交与事后正确率。不连接券商。
- **研究笔记（`/agent?tab=research`）** — 论点、证据，以及带事后结果的投资日记；`/research` 重定向到此。
- **研究助手（`/agent`）** — 基于本地档案问答；助手可保存长期记忆、把证据固定到研究项目、登记关注事件并入队调查。会话可生成只读分享链接。会话、记忆、项目与动作提案按登录账号隔离；升级前的历史数据仍作为 legacy 共享数据可见。
- **运维** — 每日本地 SQLite 备份（剔除密钥设置、完整性校验、保留 30 天）、每月恢复演练（含账本重建比对）、调度器心跳、16:40 结算 dead-man 告警、设置页「数据健康与备份」卡片，以及独立核对账本的 `pnpm paper-rebuild`。
- **任务中心（`/tasks`）** — 单 worker、`core` / `interactive` 双 lane；每个任务展示进度、尝试次数、成本与实时事件。

导航精简后合并的旧地址（`/portfolio`、`/research`）会重定向到合并后的视图；旧管线数据表只读保留（见运行手册）。

可安装为移动端 PWA，也提供 Electron 桌面端，完全离线可用。

## 研究链路

### 数据与处理流程

```mermaid
flowchart TB
  subgraph sources["数据来源"]
    news["7×24 快讯<br/>新浪 · 同花顺 · 华尔街见闻"]
    filings["T0 官方披露<br/>上交所 · 巨潮资讯 · 证监会"]
    quotes["行情数据<br/>Tushare Pro (T1) · AKShare (T2)"]
    overseas["隔夜外盘<br/>CBOE 延迟行情"]
    realtime["可选付费快照<br/>仅收带延迟标注的条目"]
  end

  subgraph signal["信号管线"]
    fetch["fetch — 新闻入库"]
    analyze["analyze — LLM 打分 1–5"]
    deep["deep-analyze<br/>行业 · 公司 · 标签"]
    threads["event-threads<br/>事件聚类 + 阶段"]
    market["fetch-market<br/>板块行情 + 回测"]
  end

  subgraph cockpit["驾驶舱管线"]
    close["daily_close<br/>日线 · 公告 · 收盘简报"]
    snap["market_snapshot<br/>行业板块日行情"]
    tick["desk_tick<br/>行业宽度 · 判断 · 预警"]
    evaluate["evaluations<br/>1 / 5 / 20 个交易日后验"]
    investigate["desk_investigation<br/>研究助手拉取证据"]
  end

  subgraph store["SQLite / libSQL — 本地文件，Vercel 上为 Turso"]
    newsdb[("news_archive · analysis_result<br/>event_threads · backtest_result")]
    mkdb[("market_data · market_bars<br/>industry_daily · overseas_quotes")]
    ckdb[("reports · judgments · alerts<br/>judgment_evidence · judgment_evaluations")]
    wdb[("tasks · notifications · theses<br/>portfolio · agent_* · llm_usage")]
  end

  subgraph app["Next.js 16 · Pages Router"]
    pages["ISR 页面 + JSON API"]
    worker["单 worker 任务队列<br/>core / interactive lane"]
    sse["SSE — 任务事件 · 研究助手会话"]
  end

  clients["Web PWA（Turso）· Electron 桌面端（本地库）"]

  news --> fetch --> analyze --> deep --> threads
  fetch --> newsdb
  analyze --> newsdb
  deep --> newsdb
  threads --> newsdb
  newsdb --> market
  quotes --> market --> mkdb
  news --> close
  filings --> close
  quotes --> close
  close --> ckdb
  close --> mkdb
  quotes --> snap --> mkdb
  newsdb --> tick
  mkdb --> tick
  tick --> ckdb
  tick --> evaluate
  evaluate --> ckdb
  ckdb --> investigate --> worker
  overseas --> mkdb
  realtime --> newsdb
  newsdb --> pages
  mkdb --> pages
  ckdb --> pages
  wdb --> pages
  pages --> clients
  pages -->|入队| worker
  worker --> wdb
  worker --> sse --> clients
```

### 调度

```mermaid
flowchart LR
  subgraph hosted["Vercel + Turso"]
    qstash["QStash<br/>每 30 分钟"]
    gh["GitHub Actions<br/>每日 21:17 UTC（兜底）"]
    cron["Vercel Cron<br/>fetch 01:17 · analyze 01:47 UTC"]
    endpoints["/api/cron/fetch · analyze · deep-analyze<br/>event-threads · fetch-market<br/>幂等 · CRON_SECRET · 自节流"]
  end
  subgraph localrun["本地 Web 与桌面端"]
    sched["进程内调度器（自托管 Web）<br/>30 秒 tick · 15:35 收盘链路<br/>新闻链路每 30 分钟"]
    esched["Electron 调度器（桌面端）<br/>默认每 30 分钟，可配置"]
    worker["任务 worker<br/>core / interactive lane"]
  end
  db[("SQLite / Turso")]

  qstash --> endpoints
  gh --> endpoints
  cron --> endpoints
  endpoints --> db
  sched --> worker
  esched --> worker
  worker --> db
```

- **每日收盘（`daily_close`）** 拉取行情、抓取官方公告，生成并校验收盘简报。
- **新闻管线（`news_pipeline`）** 抓取新闻源 → LLM 打分 → 深挖高分信号 → 串联事件线索（6 小时节流），跑在后台 lane。
- **板块快照（`market_snapshot`）** 收盘后抓取行业板块日行情并重建信号回测，盘中不写库。
- **投研台刷新（`desk_tick`）** 聚合行业宽度、成交额与动量，在一个事务里写入判断与证据，再对到期判断做事后验证。
- **深挖调查（`desk_investigation`）** 跑在交互 lane，慢证据收集不会阻塞收盘链路。

## 数据来源

| 来源 | 层级 | 用途 |
|------|------|------|
| 上海证券交易所 | T0 | 公告，仅保存标题与官方原文链接 |
| 巨潮资讯 | T0 | 深市公告 |
| 中国证监会 | T0 | 政策解读 |
| Tushare Pro | T1 | 日线行情、交易日历（`TUSHARE_TOKEN`） |
| AKShare | T2 | 通过公开接口补充行情 |
| CBOE 延迟行情 | T1 | 隔夜标普 500 / 纳斯达克 100 / 道琼斯，延迟 15 分钟 |
| 可选付费快照源 | T1 | 行情/快讯逐条带 `delaySeconds`（`REALTIME_SOURCE_URL`）；默认关闭，缺延迟标注的条目直接丢弃 |
| 新浪 / 同花顺 / 华尔街见闻 | 新闻 | 7×24 快讯，供信号管线使用 |

- 每条判断都带证据、来源名称与时间。
- **示例数据隔离**：含示例数据的库会拒绝接入真实行情（`assertNoDemoData`），示例数字与真实数字绝不混用。
- **可降级**：未配置 LLM 时简报退回确定性事实叙述，收盘链路照常完成。

## 快速开始

```bash
pnpm install
pnpm dev        # http://localhost:3000
pnpm build
pnpm start
pnpm test       # Vitest 全量
pnpm typecheck  # tsc --noEmit
pnpm paper-rebuild  # 账本重建核对：退出码 0 一致 / 1 有偏差 / 2 执行失败
```

把 `.env.example` 复制为 `.env.local` 并按需填写。应用在单用户登录门卫（`proxy.ts`）之后，首次运行会创建初始账号。会话使用 15 分钟有效的签名访问令牌（`fs_session`，HttpOnly）加 30 天轮换刷新令牌（`fs_refresh`，哈希存储）；`proxy.ts` 会在受保护请求上透明刷新过期的访问令牌，轮换后的刷新令牌在 10 秒宽限期外被重放会吊销整个会话。

## 环境变量

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `LLM_API_KEY` | LLM 密钥（简报叙述、研究助手、信号打分） | — |
| `LLM_BASE_URL` | Chat Completions 端点 | `https://api.deepseek.com/v1` |
| `LLM_MODEL` | 模型名称 | `deepseek-v4-flash` |
| `TUSHARE_TOKEN` | Tushare Pro 行情/日历凭证（也可在应用内设置） | — |
| `CRON_SECRET` | 保护 `/api/cron/*` 机器端点 | — |
| `COCKPIT_DEMO` | `1` 时播种示例数据，仅本地演示 | — |
| `DB_BACKEND` | `local` 或 `turso`；覆盖并锁定设置页的选择 | `local`（Vercel 默认 `turso`） |
| `TURSO_DATABASE_URL` | 部署用 Turso 地址；仅 Vercel 或 `DB_BACKEND=turso` 时生效 | — |
| `TURSO_AUTH_TOKEN` | 部署用 Turso token；仅 Vercel 或 `DB_BACKEND=turso` 时生效 | — |
| `DB_CONFIG_PATH` | 覆盖设置页存储选择的保存位置（仅自托管/服务端；桌面端固定使用数据目录） | 与 `NEWS_DB_PATH` 同目录的 `db-config.json` |
| `NEWS_DB_PATH` | 本地 SQLite 路径 | `news_archive.db` |
| `AUTH_DB_PATH` | 独立认证库（桌面端） | 与 `NEWS_DB_PATH` 同目录 |
| `AUTH_TOKEN_SECRET` | 访问令牌的 HMAC 密钥；未设置时首次随机生成并保存到认证库（`app_auth_config`） | 自动生成 |
| `BACKUP_DIR` | 本地数据库备份与清单目录 | 数据库同目录的 `backups/` |

解析顺序：显式 `DB_BACKEND` → Vercel（强制 Turso）→ 设置页选择 → 本地文件。只残留一个 `TURSO_DATABASE_URL` 不会生效，避免旧凭据把已有安装悄悄重定向。设置页的凭据只写入数据库旁的 `db-config.json`（权限 0600、已 gitignore）；切换后端或修改 Turso 凭据后需重启应用。

## 设计系统

界面沿用 shadcn/ui 约定：Base UI 基础件在 `components/ui/`，所有字号、间距、圆角都来自 `styles/globals.css` 的 token（`styles/cockpit.css` 的驾驶舱布局引用同一组 `--` 变量）。组件里不写死尺寸。

- **排版** — 语义字号阶梯 `micro` 11 · `caption` 12 · `body-sm` 13 · `body` 14 · `title-sm` 15 · `title` 16 · `heading` 18 · `display-sm` 20 · `display` 24 · `display-lg` 28，另有面向头部数字的流式 `hero` / `metric` / `metric-sm` 档。Tailwind 的 `--text-*` 工具类（`text-body`、`text-caption` 等）自带成对行高；语义角色类（`type-page-title`、`type-section-title`、`type-body`、`type-caption`、`type-tooltip`、`type-metric` 等）再固定字重与颜色。正文与 `strong`/`b` 最高 600；图表标签不低于 11px。
- **间距** — 4px 基准档位（0 · 2 · 4 · 6 · 8 · 10 · 12 · 16 · 20 · 24 · 32），再加角色 token：`gutter` 页面左右留白（≥640px 时 16 → 24）、`panel` 卡片内边距（16 → 20）、`hero` 主视觉/输入区内边距（20 → 24）、`page-top` 24、`page-bottom` 32、`section` 24、`head` 12。生成命名工具类（`px-gutter`、`p-panel`、`p-hero`、`pt-page-top`、`pb-page-bottom`、`gap-section`、`mb-section`、`pt-head`），`cockpit.css` 里直接写 `var(--spacing-*)`。任意值只留给几何对齐（安全区、图标预留）。
- **圆角** — 刻度 `xs` 2 · `sm` 4 · `md` 6 · `lg` 8 · `xl` 12 · `2xl` 16 · `3xl` 24 · `4xl` 32，角色别名 `chip` 4（标签）· `item` 6（菜单/侧栏项）· `control` 8（控件、内嵌小面板）· `card` 12（顶层卡片）· `hero` 16（大卡、弹窗）· `pill` 999px。组件用 `rounded-card`、`rounded-control`、`rounded-item`、`rounded-chip`、`rounded-hero`，不再写裸 `rounded-sm…rounded-2xl`。
- **主题** — 浅色 / 深色 token 分别定义在 `:root` / `.dark`；`tests/design-spacing-radius.test.ts` 守卫这些 token 定义，并禁止旧圆角档位与重复的响应式内边距写法。

## 桌面端（Electron）

离线自给自足：内置抓取与分析管线、默认本地 SQLite（可在设置中切换 Turso）、托盘通知与自动更新。

- **开发**：`pnpm dev:desktop`（Next dev + Electron 窗口）
- **本地打包（mac）**：`NEWS_DB_PATH=./seed/news_archive.db pnpm dist:dir`
- **发布**：推 `v*` tag，CI 三平台打包上传 GitHub Releases。macOS 包为 ad-hoc 签名（无 Developer ID），下载的副本首次打开会被 Gatekeeper 拦截：`xattr -cr "/Applications/Financial Signal.app"` 后再打开，或在 系统设置 → 隐私与安全性 中放行。ad-hoc 签名的 mac 包无法自动更新，需手动下载新版本。
- **数据目录**：macOS `~/Library/Application Support/financial-signal/`、Windows `%APPDATA%/financial-signal`、Linux `~/.config/financial-signal`。内含 `news_archive.db`；切换存储后还会写入 `db-config.json`。
- **首次启动**：可导入现有 `news_archive.db` 或全新开始；在设置里配置 LLM key 后分析管线自动启用。
- **调度**：内置调度器默认每 30 分钟运行一次，可在 设置 → 自动刷新 中启停或调整间隔；本地库与 Turso 均可使用。

## 部署

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/zephyr110/financial-signal)

自托管默认使用本地 SQLite；需要云端时在 设置 → 数据与存储 切换到 Turso（凭据留在宿主机 `db-config.json`），或设置 `DB_BACKEND=turso` 并提供 `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN`。Vercel 因文件系统非持久，必须使用 Turso，未显式指定时自动选择。

1. 在 [Turso](https://turso.tech) 创建数据库。
2. Vercel 配置 `TURSO_DATABASE_URL`、`TURSO_AUTH_TOKEN`、`LLM_API_KEY`、`CRON_SECRET`（无需 `DB_BACKEND`）。
3. GitHub Secrets 配置 `APP_URL` 与 `CRON_SECRET` 供兜底工作流使用。
4. 手动触发一次 `fetch` 与 `analyze` 初始化数据。

自托管若通过设置页使用 Turso，请把 `db-config.json` 放在与数据库相同的可写持久卷上；切换后端或凭据后需重启进程。

桌面端由 Electron 内置调度器驱动（默认 30 分钟，可在设置中调整）。自托管 Web 使用本地 SQLite 时，Next 进程内的调度器每 30 秒 tick：盘中抓 A 股快照、交易时段刷新外盘、15:35 排入 `daily_close`（行情 + 公告 + 简报）、`market_snapshot` 与 `desk_tick`，并每 30 分钟跑一轮 `news_pipeline`；模拟盘按 09:15、16:20 等固定节奏入队。打包桌面端（`DESKTOP_MODE=1`）跳过新闻管线，避免与 Electron 调度器重复；Vercel、构建期与演示模式不启动常驻调度。Turso 部署没有常驻调度：由 GitHub Actions（每天北京时间 05:17 跑全管线）、Vercel Cron（`fetch` + `analyze`）和可选 QStash 承担。所有端点幂等、自带节流，并受 `CRON_SECRET` 保护。

## 文档

- [驾驶舱运行手册](docs/cockpit-runbook.md) — 页面与重定向、投资顾问生命周期（授权/暂停/恢复/重置）、每日节奏、备份与恢复演练、账本重建与数据保留说明。

## 免责声明

本项目是个人研究工具，不提供投资建议，不连接任何券商，不执行真实交易；模拟盘仅使用虚拟资金做模拟成交。市场有风险，决策请自行负责。

## License

[MIT](LICENSE)
