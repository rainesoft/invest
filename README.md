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
- **Outcome Resolution & Post-Mortem (`resolve-outcomes` & `agent-post-mortem`):** Autonomously tracks live trades against market action, grading predictive accuracy and running Chief Risk Officer (CRO) weekly deep-dives.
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

**Setup** (GitHub → Settings → Secrets and variables → Actions):

- **Required secret:** `SUPABASE_ACCESS_TOKEN`, a personal access token from supabase.com → Account → Access Tokens.
- **Function secrets:** `ANTHROPIC_API_KEY`, `CRON_SECRET`, `WEBHOOK_SECRET`, `VPS_SECRET_KEY`, `ADMIN_SECRET_KEY`,
  `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `META_API_TOKEN`, `META_API_ACCOUNT_ID`, `PAYSTACK_SECRET_KEY`,
  `RESEND_API_KEY`, `TAVILY_API_KEY`, and optionally `OPENAI_API_KEY` / `AZURE_OPENAI_API_KEY`.
- **Settings** (variables or secrets): `AI_PROVIDER`, `EXECUTION_PROVIDER`, `CLAUDE_MODEL`, `OPENAI_MODEL`, `AZURE_OPENAI_ENDPOINT`,
  `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION`, `META_API_BASE_URL`, `METAAPI_REGION`, `RESEARCH_SYMBOLS`,
  `SWING_SYMBOLS`, `SCOUT_RISK_USD`, `SCOUT_DRY_RUN`, `WEEKEND_DEFENSE_DRY_RUN`.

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

The Vercel project is not connected to Git: this workflow is how production is deployed.

**Setup** (GitHub → Settings → Secrets and variables → Actions):

- **Required secrets:** `VERCEL_TOKEN` (vercel.com → Account Settings → Tokens; give it an expiry date) and
  `SUPABASE_ACCESS_TOKEN`.
- **App secrets:** `ADMIN_SECRET_KEY`, `PAYSTACK_SECRET_KEY`, and optionally `UNKEY_ROOT_KEY`.
- **Variables:** `NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY`, `NEXT_PUBLIC_PAYSTACK_ALPHA_PLAN_CODE`,
  `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME`, `NEXT_PUBLIC_SITE_URL` (default `https://raineinvest.com`),
  `VERCEL_SCOPE` (Vercel team slug; default `rainesoft`) and `VERCEL_PROJECT_NAME` (default `invest`).

The same rules apply as above: GitHub is the source of truth, and an empty value leaves the Vercel value alone.

---

_Built by Rainesoft Solutions._
