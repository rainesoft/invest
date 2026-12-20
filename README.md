# RaineInvest

An institutional-grade, fully autonomous algorithmic trading SaaS platform and
autonomous PAMM fund manager.

The RaineInvest Engine is designed to identify structural macro setups,
mathematically evaluate risk via an AI Risk Officer, autonomously execute trades
on live brokerages, manage global treasury solvency, and automatically market
its performance to scale a retail and institutional subscriber base.

## 🏗️ System Architecture

### 1. Frontend (The Vault & Storefront)

- **Framework:** Next.js (App Router) + React.
- **Styling:** Inline Vanilla CSS & Tailwind CSS, featuring a heavy dark-mode
  glassmorphic aesthetic inspired by high-end trading terminals.
- **Pages:**
  - **Landing Page:** Bento-box structural layout converting traffic to
    free-tier accounts.
  - **The Vault (`/dashboard`):** Real-time ledger tracking signals, win-rates,
    active trades, and treasury solvency.

### 2. Backend (Supabase Core)

- **Database:** PostgreSQL (Supabase) with Row Level Security (RLS) ensuring
  strict data isolation.
- **Trigger Framework:** Heavy reliance on the `pg_net` extension and Postgres
  triggers (`AFTER INSERT`). Database events instantly trigger asynchronous HTTP
  requests to Deno Edge Functions, bypassing the need for polling loops.
- **Cron Scheduler:** `pg_cron` manages all asynchronous heartbeats, strictly
  using SQL statements to invoke Edge Functions.

### 3. Intelligence & Signal Generation (The Agent Council)

- **Agent News (`agent-news`):** The Macro Scout. **Runs every hour at the top of the hour.** Operates a dual-horizon framework: forward-looking (T+90m) for pre-news volatility lockouts and speech previews, and retrospective (T-75m) for numeric deviation trade triggers (`MACRO_RULES`) and breaking catalyst reactions via Tavily. If it detects a major catalyst, it queues a signal and instantly webhooks `agent-swing` for zero-latency technical evaluation.
- **Agent Swing (`agent-swing`):** The core technical analyst. **Runs every 4 hours.** It also executes instantly via event-driven webhooks from `agent-news`. It computes Fibonacci retracements and liquidity sweeps. If technical structure aligns perfectly with pending news sentiment, it flags the trade as `APPROVED`.
- **Agent Day (`agent-day`):** The intraday pivot trader. **Runs every 30 minutes.** It evaluates current price action against the daily floor pivot regime and MACD confluence, generating S-Tier and A-Tier trades for the 30-minute timeframe.
- **AI Execution Desk (`agent-trade`):** The Chief Risk Officer. **Runs instantly** via a PostgreSQL database trigger the exact millisecond a trade is `APPROVED` (and also polls every 5 minutes as a fallback). It calculates risk, enforces strict Risk/Reward ratios, checks portfolio sizing, and dispatches the live trade to the broker.

### 4. Execution Layer (PAMM Routing & Trade Resolution)

- **The Execution Router (`agent-trade`):** A multi-tenant execution engine that
  iterates through subscribed users upon an approved S-Tier or A-Tier AI signal, calculating individualized lot allocations based on user-level parameters (`user_risk_settings`) while enforcing global safety gates (`system_settings`). For full mathematical sizing and calibration specifications, see the [PAMM Risk Management Guide](docs/PAMM%20Risk%20Management.md).
- **Master Execution:** Trades are exclusively executed on the Master Account,
  and distributed automatically to PAMM followers at the broker level.
- **Outcome Resolution & Post-Mortem (`resolve-outcomes` & `agent-post-mortem`):** Scores every published signal with the backtest harness, net of per-symbol spread and slippage, and builds a per-segment track record (`invest.signal_segment_performance`). agent-day and agent-swing use it as an **edge gate**: by default only segments with a proven record (30+ trades, t ≥ 2) are published; everything else stays in shadow and is scored until it proves itself (`SIGNAL_PUBLISH_MODE`). The weekly post-mortem reports expectancy, t-stat and costs. See [Gap Analysis](docs/Gap%20Analysis.md).
- **Treasury Management (`agent-treasury`):** Continuously calculates and monitors the aggregate Solvency Ratio (Assets / Liability), syncs Exness master balances, clears deposits, and executes PAMM internal transfers.
- **Site Reliability Engineering (`agent-sre`):** Autonomous hourly watchdog auditing 7 core diagnostic probes, auto-reconciling desynced trades, garbage-collecting stale orders, and managing emergency global circuit breakers.

#### Execution provider

The `EXECUTION_PROVIDER` function secret decides where `agent-trade` sends live orders:

| Value | Route | Needs |
|---|---|---|
| `metaapi` (default) | Straight to the broker through MetaApi | `META_API_TOKEN`, `META_API_ACCOUNT_ID`, `META_API_BASE_URL` |
| `vps` | Queued for the MT5 EA on a VPS | `VPS_SECRET_KEY`, and the EA running with the same secret |

- MetaApi orders are only sent for accounts with live execution enabled. Other accounts get paper trades.
- Orders are never resent automatically. If a response is unclear, the order is looked up by its client ID, and Telegram is alerted if it can't be found.
- Switch only when there are no open or queued trades: each provider only picks up its own queue.
- The flash-fill breaker (15-minute lockout after 2 fills in 60 seconds) runs in `vps-callback`, so it applies to `vps` only.

### 5. Validation & Statistical Risk (Pre-Live)

- **Backtest harness (`packages/backtest`):** Replays history from `market_data_pti` through a rule with no look-ahead, using the same fill/exit model as `resolve-outcomes` (with conservative same-bar handling and costs). It can also replay the agents' recorded `trade_opportunities`. A rule only goes live once it passes the out-of-sample **go-live gate**. See [Backtesting](docs/Backtesting.md).
- **VaR, CVaR & Monte Carlo (`packages/risk/var.ts`):** Historical, Gaussian and Cornish-Fisher VaR/CVaR, and a block-bootstrap Monte Carlo that estimates how likely each PAMM preset is to trip its drawdown breakers. See [PAMM Risk Management §11](docs/PAMM%20Risk%20Management.md).
- **Operating model:** Layers, client-money rule and licensing path in [PAMM Operating Model](docs/PAMM%20Operating%20Model.md).

---

## 💰 Monetization Pipeline

RaineInvest operates two distinct revenue models for its PAMM fund:

1. **Performance Plan (Free to Start)**
   - **30% Profit Split:** We only win when the user wins. A 30% performance fee
     is deducted solely on net profits generated by the AI.
   - **Key Features:** High-Water Mark Protection, Zero Management Fees, and
     Fully Automated Execution.
2. **Autopilot Pro ($80/mo)**
   - **Flat Subscription:** Users avoid performance fees completely and keep
     100% of the profits the AI generates.
   - **Key Features:** 0% Performance Fee, Unlimited Deposit Capacity, and Fully
     Automated Execution.
   - **Paystack Integration:** Webhooks automatically map successful checkout
     events to the `user_subscriptions` ledger, instantly applying the 0% fee
     tier to their PAMM account.

3. **[TODO] Developer API SaaS ($1,000+/mo B2B)**
   - A public-facing API layer (`/api/v1/signals`) secured by Unkey.
   - Designed for algorithmic developers and prop funds to pipe Rainesoft's live quantitative signals and risk-management data directly into their own local Node.js or Python environments.
   - Currently shelved to prioritize internal PAMM execution and avoid commoditizing the alpha.

---

## ⚙️ The Automation Flywheel

The system is engineered to run completely hands-off, managing its own execution, monitoring, and marketing.

- **Telegram Broadcast (`telegram-broadcast`):** A `pg_net` database trigger pushes new `APPROVED` S-Tier and A-Tier signals directly to the RaineInvest retail Telegram channel instantly via HTML formatting, explicitly ignoring rejected trades.
- **The Retail Lifecycle Hub (`email-campaigns`):** Using the **Resend API**, an automated engine manages user communication:
  - **Day 0:** Welcome to the Vault onboarding email (triggered instantly on `auth.users` insert).
  - **Day 3:** "Cost of the Delay" showcase email featuring recent winning setups.
  - **Day 7:** Direct Paystack checkout upsell to Autopilot Pro.
- **Autonomous Watchdog (`agent-sre`):** Runs every hour at `:15` to audit 7 diagnostic subsystems, auto-remedy trade desyncs, and trigger Telegram alerts if anomalies occur.
- **Weekly Intelligence & Social Reporting (`agent-post-mortem`):** Audits 7-day net R-multiple, win rate, and realized PnL, feeds structured metrics to the configured LLM (Claude by default) for institutional review, and pushes formatted social summaries to Telegram.

---

## 🗄️ Supabase: shared Rainesoft project, `invest` schema

RaineInvest runs in the shared **Rainesoft** Supabase project (`gllwpzoiiqajxqznwago`), next to the
Rainesoft Technology Institute, which owns the `public` schema. Every RaineInvest object lives in the
**`invest`** schema, and anything that has to live in a shared place is prefixed:

| Shared object | RaineInvest name |
|---|---|
| Tables, functions, policies | `invest.*` |
| Trigger on `auth.users` | `invest_on_auth_user_created` (only acts on signups tagged `app: raineinvest`) |
| Vault secrets | `invest_cron_secret`, `invest_webhook_secret`, `invest_service_role_key` |
| pg_cron jobs | `invest-*` (see `supabase/invest/cron.sql`) |

- **Clients:** every Supabase client is created with `{ db: { schema: 'invest' } }`. Raw REST calls send `Accept-Profile: invest`.
- **API:** `invest` must be listed under Dashboard → Settings → API → **Exposed schemas**.
- **Accounts:** auth users are shared. Signing up on RaineInvest passes `options.data.app = 'raineinvest'`, which creates the `invest.users` row. Existing accounts (for example Institute users) join on their first RaineInvest login via `rpc('ensure_user')`.
- **Migrations:** `supabase/migrations/` holds only the `invest` schema. The old `public`-schema history is in `supabase/migrations_legacy_public/`. **Never push it to the shared project**: it would replace the Institute's `on_auth_user_created` trigger.
- **Admins:** promote yourself with `update invest.users set is_admin = true where email = '...';` (some policies also check `invest.user_risk_settings.is_admin`).

---

## 🧰 Setting Up the Project from Scratch

Do these steps in order. Never paste secret values into issues, PRs, chat or code: the repo is public.

### 1. Supabase (shared Rainesoft project)

1. In the project `gllwpzoiiqajxqznwago`, go to Dashboard → Settings → API → **Exposed schemas** and add `invest`.
2. Apply the migrations in `supabase/migrations/`. They only touch the `invest` schema.
   **Never** apply `supabase/migrations_legacy_public/`.
3. Create a personal access token (supabase.com → Account → Access Tokens) for the `SUPABASE_ACCESS_TOKEN` secret below.

### 2. GitHub secrets and variables

Add these in GitHub → repo **Settings → Secrets and variables → Actions**. GitHub is the source of truth: the deploy
workflows copy these values into Supabase, Vault and Vercel on every run. An empty value means "leave the current value alone".

**Secrets** (Secrets tab):

| Name | Needed for | Required? | Where to get it / what it is |
|---|---|---|---|
| `SUPABASE_ACCESS_TOKEN` | Both deploys | **Yes** | Supabase personal access token (step 1.3). |
| `VERCEL_TOKEN` | Web deploy | **Yes** | vercel.com → Account Settings → Tokens. Scope it to the `rainesoft` team and give it an expiry date. |
| `CRON_SECRET` | Functions | **Yes** | A random string you generate. pg_cron sends it as `x-cron-secret`; also written to Vault as `invest_cron_secret`. |
| `WEBHOOK_SECRET` | Functions | **Yes** | A random string you generate. Database webhooks send it as `x-webhook-secret`; also written to Vault as `invest_webhook_secret`. |
| `ADMIN_SECRET_KEY` | Functions + web | **Yes** | A random string you generate. Shared by the admin deposit-approval route and `agent-treasury`. |
| `ANTHROPIC_API_KEY` | Functions | **Yes** if `AI_PROVIDER=claude` | Claude Console → API keys. |
| `OPENAI_API_KEY` | Functions | If `AI_PROVIDER=openai`, or as the refusal fallback | platform.openai.com → API keys. |
| `AZURE_OPENAI_API_KEY` | Functions | Only with Azure OpenAI | Azure portal. Also needs the `AZURE_OPENAI_*` variables. |
| `META_API_TOKEN` | Functions | **Yes** (market data + execution) | MetaApi dashboard → API token. |
| `META_API_ACCOUNT_ID` | Functions | **Yes** | MetaApi dashboard → your MT5 account ID. |
| `PAYSTACK_SECRET_KEY` | Functions + web | **Yes** | Paystack → Settings → API Keys & Webhooks. Also used to verify webhook signatures. |
| `TAVILY_API_KEY` | Functions | **Yes** (agent-news search) | tavily.com → API keys. |
| `TELEGRAM_BOT_TOKEN` | Functions | **Yes** for alerts and signals | Telegram @BotFather. |
| `TELEGRAM_CHAT_ID` | Functions | **Yes** for alerts | ID of the admin channel or chat that receives alerts and macro cards. |
| `TELEGRAM_WEBHOOK_SECRET` | Functions | No | Derived from `WEBHOOK_SECRET` when unset. If you set it, use only letters, digits, `_` and `-`. |
| `RESEND_API_KEY` | Functions | No (emails are skipped without it) | resend.com → API keys. |
| `VPS_SECRET_KEY` | Functions | Only with the MT5 VPS bridge | A random string you generate; the VPS EA must use the same value. |
| `UNKEY_ROOT_KEY` | Web | No (public signals API) | unkey.com → root key. |
| `PROMO_COUPON_CODE` | Web | No (coupons are off without it) | Any code you choose. A signed-in user who enters it gets the 90-day Pro trial once per account. Keep it out of the repo. |

**Variables** (Variables tab). Most of these may also be stored as secrets:

| Name | Default | Purpose |
|---|---|---|
| `SUPABASE_PROJECT_REF` | `gllwpzoiiqajxqznwago` | Supabase project to deploy to. |
| `AI_PROVIDER` | `claude` | `claude` or `openai`. Switches every agent's LLM. |
| `CLAUDE_MODEL` / `OPENAI_MODEL` | `claude-opus-5-5` / `gpt-6-astra` | Model overrides. |
| `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION` | none | Only with Azure OpenAI. |
| `EXECUTION_PROVIDER` | `metaapi` | `metaapi` or `vps` (see *Execution provider* above). |
| `META_API_BASE_URL` | London client API (`https://mt-client-api-v1.london.agiliumtrade.ai`) | MetaApi trading API URL for your account's region. |
| `METAAPI_REGION` | `new-york` | Region of your MetaApi account, e.g. `london`. |
| `SCOUT_DRY_RUN` | none | Set to `true` until live trading is approved. agent-news then logs instead of queueing trades. |
| `WEEKEND_DEFENSE_DRY_RUN` | none | Set to `true` until you want the weekend kill-switch to close positions. |
| `SCOUT_RISK_USD` | `500` | Dollar risk per trade that agent-news sizes its scout trades with. |
| `PRO_PRICE_USD` | `19` | Pro plan price in USD. The Paystack webhook only upgrades a user when the GHS payment is at least 95% of this at the current rate. Keep it equal to the price on the dashboard. |
| `RESEARCH_SYMBOLS`, `SWING_SYMBOLS` | built-in lists | Comma-separated symbols the agents scan. |
| `NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY` | none | Paystack public key (`pk_live_...`). **Required** for checkout. |
| `NEXT_PUBLIC_PAYSTACK_ALPHA_PLAN_CODE` | none | Plan code of the Alpha subscription in Paystack (step 5). |
| `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME` | `RaineBankBot` | Bot username (without `@`) for the "connect Telegram" link. |
| `NEXT_PUBLIC_SITE_URL` | `https://raineinvest.com` | Public site URL. |
| `VERCEL_SCOPE` | `rainesoft` | Vercel team slug. |
| `VERCEL_PROJECT_NAME` | `invest` | Vercel project name. |
| `VERCEL_CREATE_PROJECT` | `false` | Set to `true` to let the workflow create a missing Vercel project. |

**Set automatically, so you don't add them anywhere:**
- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`: Supabase provides them to functions. The web deploy reads them from the Supabase Management API.
- `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`: same.
- Vault secret `invest_service_role_key`: written by the functions deploy from the legacy service_role key.

**Optional web-only settings.** These are not synced from GitHub, so set them in Vercel → Project → Settings → Environment Variables if you need them:
- `PAYSTACK_CHARGE_CURRENCY` (default `GHS`)
- `FX_MARGIN_PCT` (default `0`; a fraction, max `0.1`)
- `DEPOSIT_MIN_USD` (default `1`)

### 3. Check the configuration

Run **Actions → check-config → Run workflow**. It lists every secret and variable as set or MISSING, without
printing any values, and checks that the Supabase and Vercel tokens work.

### 4. Deploy the Edge Functions

Run **Actions → deploy-supabase-functions → Run workflow**. It syncs function secrets and Vault secrets, deploys
every function and registers the Telegram webhook. See *Edge Function Deploys* below.

### 5. Paystack

1. In Paystack → Settings → API Keys & Webhooks, set the webhook URL to
   `https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/paystack-webhook`.
2. Create the Alpha subscription plan **in GHS**, because Paystack Ghana can't charge USD. Save its plan code as
   `NEXT_PUBLIC_PAYSTACK_ALPHA_PLAN_CODE`.

### 6. Schedule the agents

After step 4 has run (functions deployed and `invest_*` Vault secrets present), run `supabase/invest/cron.sql`
in the SQL editor. It creates the `invest-*` pg_cron jobs.

### 7. Deploy the web app (Vercel)

1. Create the project `invest` in the `rainesoft` Vercel team, or set `VERCEL_CREATE_PROJECT=true`.
2. Run **Actions → deploy-web → Run workflow**. It sets the root directory (`apps/raineinvest`), copies the
   environment variables, attaches `raineinvest.com` / `www.raineinvest.com` and deploys to production.
3. Point the domains' DNS at Vercel if the workflow warns that a domain is not verified.

### 8. First admin and go-live checks

1. Sign up on the site. Then promote yourself in SQL:
   `update invest.users set is_admin = true where email = '<you>';`
2. Test a deposit, a withdrawal and the admin approval buttons with small amounts.
3. Keep `SCOUT_DRY_RUN=true` and `WEEKEND_DEFENSE_DRY_RUN=true` until live trading is approved.
   Signals are only executed for users with funded `invest.user_risk_settings`.

---

## 🚀 Local Development Quick Start

1. **Install Dependencies**
   If you do not have Node.js and `pnpm` installed, please refer to the [Developer Setup Guide](docs/developer_setup.md) for full installation instructions (including Mac/Homebrew). Once installed, run:
   ```bash
   pnpm install
   ```

   *Alternative:* If you already have Docker running, you can skip `pnpm install` and use the Docker alias to boot the environment: `docker compose up --build`.

2. **Environment Configuration** Copy `.env.example` to `.env` and fill in the
   required keys:
   - `NEXT_PUBLIC_SUPABASE_URL` & `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - Edge Secrets (Set via `supabase secrets set`): `TELEGRAM_BOT_TOKEN`,
     `META_API_TOKEN`, `RESEND_API_KEY`, `PAYSTACK_SECRET_KEY`,
     `TAVILY_API_KEY`, plus the AI provider (see below).
   - **AI provider:** every agent calls the LLM through `packages/core/llm/`.
     Set `AI_PROVIDER=claude` (default) with `ANTHROPIC_API_KEY`, or
     `AI_PROVIDER=openai` with `OPENAI_API_KEY` (or the Azure OpenAI vars).
     Optional model overrides: `CLAUDE_MODEL` (default `claude-opus-5-5`),
     `OPENAI_MODEL` (default `gpt-6-astra`).

3. **Database Initialization** Run the local Supabase stack and apply
   migrations:
   ```bash
   npx supabase start
   ```

4. **Run the Next.js Frontend**
   ```bash
   pnpm dev
   ```

5. **Deploy Edge Functions**
   Pushing to `main` deploys them automatically (see below). To deploy by hand:
   ```bash
   npx supabase functions deploy --project-ref gllwpzoiiqajxqznwago
   ```

---

## 🚢 Edge Function Deploys (GitHub Actions)

`.github/workflows/deploy-functions.yml` runs on every push to `main` that touches
`supabase/functions/`, `packages/`, `deno.json` or `supabase/config.toml`. You can also run it by hand
from **Actions → deploy-supabase-functions → Run workflow**. It:

1. Copies function secrets from GitHub into Supabase (`supabase secrets set`).
2. Copies the database's own secrets into Vault (`scripts/ci/sync-vault-secrets.sh`):
   `invest_cron_secret` from `CRON_SECRET`, `invest_webhook_secret` from `WEBHOOK_SECRET`, and
   `invest_service_role_key` from the Supabase Management API (the legacy service_role key; no GitHub secret needed).
3. Deploys every function in `supabase/functions/` to `gllwpzoiiqajxqznwago`.
4. Registers the Telegram bot's webhook (`telegram-webhook`) with `TELEGRAM_WEBHOOK_SECRET` as its secret token.
   You don't need to create that secret: if it isn't set in GitHub, the workflow derives it from `WEBHOOK_SECRET`
   (HMAC-SHA256 with a fixed label). If you do set it, use letters, digits, `_` and `-` only.

It never runs database migrations.

**Setup:** the secrets and variables it uses are listed in *Setting Up the Project from Scratch → 2*.

**Rules:**

- **GitHub is the source of truth.** Each run overwrites the matching Supabase secrets, so change values in GitHub,
  not in the Supabase dashboard.
- **Empty means "leave alone".** A secret that isn't set in GitHub is skipped, and the Supabase value is kept.
- **Vault follows GitHub.** pg_cron and the database webhooks send `invest_cron_secret` and `invest_webhook_secret`,
  which the functions compare with `CRON_SECRET` and `WEBHOOK_SECRET`. The workflow writes the GitHub values into
  Vault, so they always match. Don't edit those Vault secrets by hand.
- **`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`** are provided to functions by Supabase and can't be set.
- **New secrets:** when a function starts reading a new secret, add it to the workflow's env block and the
  script's name list.

---

## 🌐 Web App Deploys (GitHub Actions → Vercel)

`.github/workflows/deploy-web.yml` runs on every push to `main` that touches `apps/raineinvest/` or the
workspace files, and by hand from **Actions → deploy-web → Run workflow**. It:

1. Finds the Vercel project and sets framework Next.js and root directory `apps/raineinvest`. It stops if the
   project is missing, unless the variable `VERCEL_CREATE_PROJECT=true` is set.
2. Copies the environment variables into Vercel for production and preview (`scripts/ci/vercel-setup.sh`).
   The Supabase URL, anon key and legacy service_role key come straight from the Supabase Management API.
3. Attaches `raineinvest.com` and `www.raineinvest.com`, and warns if a domain is not verified.
4. Deploys to production with the Vercel CLI. Vercel builds the app.

If the Vercel project is also connected to Git, Vercel builds every push and PR as well; this workflow is what
sets the project's settings and environment variables. Vercel installs dependencies with npm, because
`pnpm-lock.yaml` is gitignored, so every dependency must install cleanly with plain `npm install`.

**Setup:** the secrets and variables it uses are listed in *Setting Up the Project from Scratch → 2*.

The same rules apply as above: GitHub is the source of truth, and an empty value leaves the Vercel value alone.

---

_Built by Rainesoft Solutions._
