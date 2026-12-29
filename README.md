# Financial Signal · 财经信号

[English](README.md) · [中文](README_CN.md)

A personal research cockpit for the A-share market. It turns official disclosures, daily quotes and overnight overseas moves into a daily market judgment, industry-by-industry calls, risk alerts and evidence-backed deep dives. No broker connection and no real orders — the optional paper-trading desk uses virtual capital with simulated fills only. Nothing here is investment advice.

Repository: [github.com/zephyr110/financial-signal](https://github.com/zephyr110/financial-signal)

![today](https://cdn.jsdelivr.net/gh/zephyr110/blog-img/1797418418794-__2026-12-16_18.52.05.png)

![key event](https://cdn.jsdelivr.net/gh/zephyr110/blog-img/1797418507569-__2026-12-16_18.51.51.png)

## What it does

- **Today overview (`/today`)** — the closing brief: what moved the market, which industries strengthened or weakened, and the news feed that drove it (the content-header tabs switch to `/` for the news feed, `/analysis` for signal analysis — industry heat, sentiment distribution, event threads, signal backtest and timeline, with drill-downs to `/signal/:id`, `/thread/:id` and the `/analytics/value` report — and `/desk`, the cockpit view with market pulse, ranked industry judgments, open risk alerts and overnight overseas quotes).
- **Watchlist & portfolio (`/watchlist`, `?tab=portfolio`)** — codes, industry exposure and your own notes; industry judgments are ordered by what you actually hold. `/portfolio` redirects to the portfolio tab.
- **Investment advisor (`/paper`, `/paper/agent`)** — an investment-advisor agent trading a virtual book with virtual capital only. You authorize it once (choose the standard or conservative risk tier, confirm the consent text; principal ¥10,000–¥10,000,000, default ¥200,000): it writes a plan after each close, executes at the next open and at intraday checkpoints inside fixed risk limits, then settles and scores it against the Shanghai Composite every day. Pause requires a reason, revokes authorization and cancels pre-cutoff orders; resume re-authorizes under the same locked policy; reset blocks on open orders, closes the current experiment (kept read-only) and starts a fresh one. A shadow account trades only the rule-engine cards as a pure-rule baseline, and `/paper/agent` replays plans, decisions, fills and post-hoc hit rates. No broker connection.
- **Research notes (`/agent?tab=research`)** — theses, evidence and a journal of decisions with their outcomes; `/research` redirects here.
- **Research assistant (`/agent`)** — ask questions over the local archive; the agent can save memories, pin evidence to projects, document watch items and queue investigations. Sessions can be shared as read-only links. Sessions, memories, projects and action proposals are scoped to the signed-in account; rows created before this change stay visible as legacy shared data.
- **Operations** — daily local SQLite backup (secret settings redacted, integrity checked, 30-day retention), monthly restore drill including ledger rebuild, scheduler heartbeat, a 16:40 settlement dead-man alert, a data-health panel in Settings, and `pnpm paper-rebuild` for independent ledger verification.
- **Task center (`/tasks`)** — a single worker with `core` / `interactive` lanes; each task shows progress, attempts, cost and live events.

Legacy addresses merged in the navigation cleanup (`/portfolio`, `/research`) redirect to the merged views; historical pipeline tables stay read-only (see the runbook).

Installable as a PWA on mobile, and shipped as an Electron desktop app for fully offline use.

## Research pipeline

### Data & processing flow

```mermaid
flowchart TB
  subgraph sources["Data sources"]
    news["7×24 flash news<br/>Sina · 10jqka · Wallstreetcn"]
    filings["T0 official filings<br/>SSE · CNINFO · CSRC"]
    quotes["Market data<br/>Tushare Pro (T1) · AKShare (T2)"]
    overseas["Overnight moves<br/>CBOE delayed quotes"]
    realtime["Optional paid snapshot<br/>delay-labeled items only"]
  end

  subgraph signal["Signal pipeline"]
    fetch["fetch — news ingest"]
    analyze["analyze — LLM score 1–5"]
    deep["deep-analyze<br/>industries · companies · tags"]
    threads["event-threads<br/>clusters + stage"]
    market["fetch-market<br/>sector quotes + backtest"]
  end

  subgraph cockpit["Cockpit pipeline"]
    close["daily_close<br/>bars · filings · closing brief"]
    snap["market_snapshot<br/>sector daily bars"]
    tick["desk_tick<br/>breadth · judgments · alerts"]
    evaluate["evaluations<br/>1 / 5 / 20 trading days"]
    investigate["desk_investigation<br/>agent evidence pull"]
  end

  subgraph store["SQLite / libSQL — local file, Turso on Vercel"]
    newsdb[("news_archive · analysis_result<br/>event_threads · backtest_result")]
    mkdb[("market_data · market_bars<br/>industry_daily · overseas_quotes")]
    ckdb[("reports · judgments · alerts<br/>judgment_evidence · judgment_evaluations")]
    wdb[("tasks · notifications · theses<br/>portfolio · agent_* · llm_usage")]
  end

  subgraph app["Next.js 16 · Pages Router"]
    pages["ISR pages + JSON APIs"]
    worker["single task worker<br/>core / interactive lanes"]
    sse["SSE — task events · agent chat"]
  end

  clients["Web PWA (Turso) · Electron desktop (local DB)"]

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
  pages -->|enqueue| worker
  worker --> wdb
  worker --> sse --> clients
```

### Scheduling

```mermaid
flowchart LR
  subgraph hosted["Vercel + Turso"]
    qstash["QStash<br/>every 30 min"]
    gh["GitHub Actions<br/>daily 21:17 UTC (fallback)"]
    cron["Vercel Cron<br/>fetch 01:17 · analyze 01:47 UTC"]
    endpoints["/api/cron/fetch · analyze · deep-analyze<br/>event-threads · fetch-market<br/>idempotent · CRON_SECRET · self-throttled"]
  end
  subgraph localrun["Local web & desktop"]
    sched["In-process scheduler (self-hosted web)<br/>30 s tick · 15:35 close chain<br/>news pass every 30 min"]
    esched["Electron scheduler (desktop)<br/>every 30 min, configurable"]
    worker["task worker<br/>core / interactive lanes"]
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

- **Daily close (`daily_close`)** pulls quotes, ingests official announcements and produces the verified closing brief.
- **News pipeline (`news_pipeline`)** fetches sources → LLM scoring → deep-dives high-score signals → clusters event threads (6-hour throttle), on the background lane.
- **Market snapshot (`market_snapshot`)** pulls daily sector quotes after the close and rebuilds the signal backtest; it writes nothing intraday.
- **Desk tick (`desk_tick`)** aggregates industry breadth, turnover and momentum, writes judgments and evidence in one transaction, then evaluates matured judgments against realized returns.
- **Investigations (`desk_investigation`)** run on the interactive lane so slow evidence collection never blocks the closing pipeline.

The desktop app bundles the same pipelines and runs them inside Electron against its local SQLite file. On the web (Turso) the jobs above are triggered by the schedulers shown, and read-heavy pages are served through ISR, HTTP caching and in-process TTL caches to keep per-visit row reads bounded.

## Data sources

| Source | Tier | Use |
|--------|------|-----|
| Shanghai Stock Exchange (SSE) | T0 | Announcements, original links only |
| CNINFO (巨潮资讯) | T0 | Shenzhen-listed announcements |
| CSRC (中国证监会) | T0 | Policy interpretations |
| Tushare Pro | T1 | Daily bars, trading calendar (`TUSHARE_TOKEN`) |
| AKShare | T2 | Supplementary market data via public endpoints |
| CBOE delayed quotes | T1 | Overnight S&P 500 / NASDAQ 100 / Dow, 15-minute delay |
| Optional paid snapshot | T1 | Quotes/news with per-item `delaySeconds` (`REALTIME_SOURCE_URL`); disabled by default, items without a delay label are dropped |
| Sina / 10jqka / Wallstreetcn | news | 7×24 flash news for the signal pipeline |

- Every displayed judgment carries its evidence, source name and timestamp.
- **Demo isolation**: a demo database refuses to ingest real market data (`assertNoDemoData`), so sample and real numbers are never mixed.
- **Graceful degradation**: without an LLM key the brief falls back to deterministic facts and the closing pipeline still completes.

## Quick start

```bash
pnpm install
pnpm dev        # http://localhost:3000
pnpm build
pnpm start
pnpm test       # Vitest full suite
pnpm typecheck  # tsc --noEmit
pnpm paper-rebuild  # ledger rebuild check (exit 0 consistent / 1 drift / 2 error)
```

Copy `.env.example` to `.env.local` and fill in what you need. The app is behind a single-user login gate (`proxy.ts`); the first account is seeded on first run. Sessions use a 15-minute signed access token (`fs_session`, HttpOnly) plus a 30-day rotating refresh token (`fs_refresh`, stored hashed); `proxy.ts` transparently refreshes expired access tokens on protected requests, and reuse of a rotated refresh token beyond a 10-second grace window revokes the session.

## Configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `LLM_API_KEY` | LLM API key (brief narration, agent, signal scoring) | — |
| `LLM_BASE_URL` | Chat completions endpoint | `https://api.deepseek.com/v1` |
| `LLM_MODEL` | Model name | `deepseek-v4-flash` |
| `TUSHARE_TOKEN` | Tushare Pro token for quotes and calendar (also settable in-app) | — |
| `CRON_SECRET` | Protects `/api/cron/*` machine endpoints | — |
| `COCKPIT_DEMO` | `1` seeds sample data for local demos only | — |
| `DB_BACKEND` | `local` or `turso`; overrides and locks the in-app choice | `local` (`turso` on Vercel) |
| `TURSO_DATABASE_URL` | Turso URL for deployment; ignored unless on Vercel or `DB_BACKEND=turso` | — |
| `TURSO_AUTH_TOKEN` | Turso token for deployment; ignored unless on Vercel or `DB_BACKEND=turso` | — |
| `DB_CONFIG_PATH` | Where the Settings storage choice is saved (server/self-host only; the desktop app always uses its data directory) | `db-config.json` beside `NEWS_DB_PATH` |
| `NEWS_DB_PATH` | Local SQLite path | `news_archive.db` |
| `AUTH_DB_PATH` | Separate auth database (desktop) | beside `NEWS_DB_PATH` |
| `AUTH_TOKEN_SECRET` | HMAC secret for access tokens; if unset, a random secret is generated once and persisted in the auth database (`app_auth_config`) | auto-generated |
| `BACKUP_DIR` | Directory for local database backups and manifests | `backups/` beside the database |

Resolution order: explicit `DB_BACKEND` → Vercel (Turso required) → in-app setting → local file. A leftover `TURSO_DATABASE_URL` alone is ignored, so stale credentials cannot silently redirect an existing install. In-app credentials are written only to `db-config.json` (mode 0600, git-ignored) beside the database; switching the backend or changing Turso credentials requires an app restart.

## Design system

The UI follows shadcn/ui conventions: Base UI primitives live in `components/ui/`, and every type, spacing and radius value comes from tokens in `styles/globals.css` (cockpit layout primitives in `styles/cockpit.css` reference the same `--` variables). Components never hardcode sizes.

- **Typography** — semantic scale `micro` 11 · `caption` 12 · `body-sm` 13 · `body` 14 · `title-sm` 15 · `title` 16 · `heading` 18 · `display-sm` 20 · `display` 24 · `display-lg` 28, plus fluid `hero` / `metric` / `metric-sm` steps for headline numbers. Tailwind `--text-*` utilities (`text-body`, `text-caption`, …) carry matched line-heights; semantic role classes (`type-page-title`, `type-section-title`, `type-body`, `type-caption`, `type-tooltip`, `type-metric`, …) also fix weight and colour. Body and `strong`/`b` stop at semibold 600; chart labels stay ≥ 11px.
- **Spacing** — 4px base steps (0 · 2 · 4 · 6 · 8 · 10 · 12 · 16 · 20 · 24 · 32) plus role tokens: `gutter` page side padding (16 → 24 at ≥640px), `panel` card padding (16 → 20), `hero` hero/input padding (20 → 24), `page-top` 24, `page-bottom` 32, `section` 24, `head` 12. They emit named utilities (`px-gutter`, `p-panel`, `p-hero`, `pt-page-top`, `pb-page-bottom`, `gap-section`, `mb-section`, `pt-head`) and are consumed as `var(--spacing-*)` in `cockpit.css`. Arbitrary values are reserved for geometry (safe-area insets, icon reservations).
- **Radius** — scale `xs` 2 · `sm` 4 · `md` 6 · `lg` 8 · `xl` 12 · `2xl` 16 · `3xl` 24 · `4xl` 32 with role aliases `chip` 4 (tags) · `item` 6 (menu/sidebar rows) · `control` 8 (controls, nested tiles) · `card` 12 (top-level cards) · `hero` 16 (large cards, dialogs) · `pill` 999px. Components use `rounded-card`, `rounded-control`, `rounded-item`, `rounded-chip`, `rounded-hero` rather than raw `rounded-sm…rounded-2xl`.
- **Themes** — light and dark token sets live under `:root` / `.dark`; `tests/design-spacing-radius.test.ts` guards the token definitions and forbids legacy radius classes or duplicated responsive padding pairs.

## Desktop app (Electron)

Fully self-contained: built-in fetch and analysis pipelines, local SQLite by default (Turso optional in Settings), tray notifications and auto-update.

- **Develop**: `pnpm dev:desktop` (Next dev server + Electron window)
- **Package locally (mac)**: `NEWS_DB_PATH=./seed/news_archive.db pnpm dist:dir`
- **Release**: push a `v*` tag; CI builds all three platforms and uploads to GitHub Releases. macOS builds are ad-hoc signed (no Developer ID), so Gatekeeper blocks the first launch of a downloaded copy: `xattr -cr "/Applications/Financial Signal.app"` then open, or allow it under System Settings → Privacy & Security. Ad-hoc signed macOS builds cannot auto-update; download new versions manually.
- **Data directory**: macOS `~/Library/Application Support/financial-signal/`, Windows `%APPDATA%/financial-signal`, Linux `~/.config/financial-signal`. It holds `news_archive.db` and, after switching storage, `db-config.json`.
- **First run**: import an existing `news_archive.db` or start fresh, then set the LLM key in Settings.
- **Scheduling**: the built-in scheduler runs every 30 minutes; enable, pause or change the interval in Settings → 自动刷新. It works with both local and Turso storage.

## Deployment

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/zephyr110/financial-signal)

Self-hosted runs default to a local SQLite file. To use Turso, pick it in Settings → 数据与存储 (credentials stay on the host in `db-config.json`) or set `DB_BACKEND=turso` with `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN`. On Vercel, Turso is required and selected automatically because the filesystem is ephemeral.

1. Create a database on [Turso](https://turso.tech).
2. Set `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `LLM_API_KEY` and `CRON_SECRET` in Vercel (no `DB_BACKEND` needed).
3. Configure GitHub Secrets `APP_URL` and `CRON_SECRET` for the fallback workflow.
4. Trigger `fetch` and `analyze` once to seed initial data.

When using Settings-based Turso on a self-hosted server, keep `db-config.json` on the same persistent, writable volume as the database and restart after changing the backend or credentials.

Desktop builds run an Electron scheduler (30 minutes by default, configurable in Settings). A self-hosted Web instance backed by local SQLite also runs an in-process scheduler that ticks every 30 seconds: intraday A-share snapshots, overseas quotes during market hours, the 15:35 close chain (`daily_close` for prices + filings + brief, `market_snapshot` and `desk_tick`), a `news_pipeline` pass every 30 minutes, and the paper-trading rhythm. Packaged desktop builds (`DESKTOP_MODE=1`) skip the news pass to avoid duplicating the Electron scheduler; Vercel, build and demo modes never start it. Turso deployments have no resident scheduler: GitHub Actions (daily full pipeline at 05:17 Beijing time), Vercel Cron (`fetch` + `analyze`) and optional QStash cover that role. All endpoints are idempotent, self-throttle, and are protected by `CRON_SECRET`.

## Documentation

- [Cockpit runbook](docs/cockpit-runbook.md) — pages and redirects, the investment-manager lifecycle (authorize / pause / resume / reset), daily schedule, backups, restore drills, ledger rebuild and data-retention notes.

## Disclaimer

This project is a personal research tool. It does not provide investment advice, does not connect to any broker and never places real orders; paper trading uses virtual capital and simulated fills only. Markets carry risk; decisions are your own.

## License

[MIT](LICENSE)
