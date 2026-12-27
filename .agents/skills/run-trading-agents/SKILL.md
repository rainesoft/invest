---
name: run-trading-agents
description: Complete instructions and scripts to execute AI trading agents (agent-news, agent-day, agent-swing) on production, analyze Trading Central chartist patterns, Fibonacci & SMC confluence, inspect S/A-Tier signals via Supabase, and optimize agent tier generation.
---

# Running Trading Agents & Signal Analysis

This skill outlines the process for executing the full multi-agent trading pipeline (`agent-news`, `agent-day`, `agent-swing`) against the production environment and analyzing generated signals for S-Tier and A-Tier confluence.

> [!IMPORTANT]
> **Execution depends on live state, so check it before every run.** New signals fire database triggers:
> - `on_signal_execute` calls `agent-trade` for APPROVED signals. It places broker orders only for users with funded `user_risk_settings` (`portfolio_capital > 0`). With none, it marks the signal `REJECTED` ("No funded PAMM users found").
> - `on_signal_generated` calls `telegram-broadcast` (users with a `telegram_chat_id` only).
> - `on_signal_rejected` calls `agent-trade` `AUTO_EJECT`.
>
> Before a run, check funded users, live-execution users, Telegram-linked users and the auto-trading switch:
> ```sql
> select
>   (select count(*) filter (where portfolio_capital > 0) from invest.user_risk_settings) as funded_users,
>   (select count(*) filter (where is_live_execution_enabled) from invest.user_risk_settings) as live_exec_users,
>   (select count(*) filter (where telegram_chat_id is not null) from invest.user_risk_settings) as telegram_users,
>   (select value from invest.system_settings where key = 'auto_trading_enabled') as auto_trading;
> ```
> `telegram_chat_id` lives on `invest.user_risk_settings`; `invest.users` has no such column.
> Never run against production while funded users exist unless the owner has approved live execution.
>
> **Live since 21 Dec 2026:** `auto_trading_enabled = true`, one funded live user (david@rainesoft.com, master account) and `EXECUTE_TIERS=S,A`. Scheduled S/A signals now place real MetaAPI trades. Manual runs still cannot execute (they store `PENDING_APPROVAL`). Also check the drawdown baseline, because `agent-trade` blocks every trade beyond 1.5x `max_drawdown_pct` from the high-water mark:
> ```sql
> select portfolio_capital, high_water_mark_equity, daily_starting_equity,
>        round(1 - portfolio_capital / nullif(high_water_mark_equity, 0), 3) as drawdown_from_hwm
> from invest.user_risk_settings where portfolio_capital > 0;
> ```
> A large drawdown right after the capital was edited by hand (for example HWM 5000 vs capital 621) is a stale baseline, not a real loss. Tell the owner; resetting `high_water_mark_equity` and `daily_starting_equity` is a live DB write and needs approval.

> [!WARNING]
> **Known side effects of a manual run** (as of Dec 2026):
> - `agent-news` posts MACRO CATALYST cards to the `TELEGRAM_CHAT_ID` channel even when `SCOUT_DRY_RUN=true`. Dry run gates only its rule-based queueing.
> - With `is_manual: true`, both `agent-day` and `agent-swing` insert signals as `PENDING_APPROVAL`, so `on_signal_execute` (APPROVED only) never fires and `published_at` stays null.
> - Manual runs **skip the edge gate** (`edge_shadow = false`). `telegram-broadcast` ignores only `REJECTED`, `edge_shadow = true` and `rule-*` rows, so an S/A-Tier manual signal would be sent to every Pro subscriber with Telegram linked. Check `telegram_users` first; if it is above 0, tell the owner before running.
> - Example prices further down (gold $4,400, BTC $79k, UKOIL $102) are historical. Never reuse them as current levels; pull live prices (see `.agents/AGENTS.md` data hierarchy).

---

## 0. Standard run prompt: learn, run, record

Use this as the default request for a pareto run. Each run starts from the scored record and ends by writing down what it learned, so the next run is better informed.

```text
Use the run-trading-agents skill (.agents/skills/run-trading-agents/SKILL.md) to run and review the
trading pipeline (agent-news, raine-news, agent-day, agent-swing) on the pareto symbols
XAUUSD, XAGUSD, UKOIL and BTCUSD.

1. Pre-flight (read-only)
   - Run the skill's pre-flight: funded, live and Telegram-linked users; auto_trading_enabled;
     EXECUTE_TIERS; the drawdown baseline (high-water mark vs capital); open or PENDING_APPROVAL rows
     on these symbols; data freshness; MetaAPI candle failures in the last 24 hours.
   - Note the UTC time, the session and any blackout windows (crypto around the US cash open,
     high-impact USD events). Don't run crypto inside a blackout.
   - Stop and tell me if anything would make the run unsafe or misleading.

2. Learn from the record before running
   - Read invest.signal_segment_performance for these symbols (trades, expectancy_r, t_stat by
     source, timeframe, side and setup) and the last 20 scored WON/LOST signals with r_multiple,
     exit_reason and ai_summary.
   - Group the last 24 hours of rejections (audit_log REJECTED_BY_*, REJECTED rows) by reason.
   - Say what worked, what lost and why, and which rejections were right versus caused by bad
     data, a bug or a rule that is too strict.
   - Check calibration: did higher-confidence signals actually score better? If there are too few
     scored trades to tell, say so.

3. News
   - Read agent-news (MACRO_SCOUT) and raine-news (NEWS_ANALYST_SHADOW). Treat a catalyst as real
     only when two independent publishers agree, and flag headlines that contradict each other.

4. Run the agents
   - Read the latest scheduled runs first; they go through the edge gate and can execute.
   - Fire manual runs (is_manual) only where scheduled results are stale, one per agent and
     symbol. Manual rows are PENDING_APPROVAL and never execute, but they feed the agents' memory,
     can put a symbol into sleep mode and fill the per-symbol limits that block scheduled runs.
   - Record when each request actually ran (net._http_response.created).

5. Independent check
   - Work out the daily structure yourself: SMA20/50/100, the 60-day range, Fibonacci
     retracements and extensions, ATR, key support and resistance. Compare it with the agents'
     levels, and point out any wrong or inconsistent data the agents used.

6. Report
   - One table of every signal and rejection: agent, symbol, side, confidence and tier, order
     type, entry, SL, TP1-TP3, R:R, status, edge_shadow and rejection reason.
   - For each candidate: dollar risk at 0.01 lot and at our sizing (`risk_per_trade_pct` of current capital), and
     whether agent-trade can actually size it.
   - Expected value from the segment's measured win rate. If there is no record, say so; don't
     assume a win rate.
   - Name the best S-Tier signal (or "none") and the most profitable trade we can actually take,
     with reasons. "No trade" is a valid answer.

7. Improve and record lessons
   - If no S-Tier signal came out, give the blocking cause per symbol: the market (a correct "no
     trade"), bad data, a bug, a rule, news, or account size.
   - Rank proposed fixes by evidence. Each fix names the record it rests on and how we'll measure
     it (segment expectancy, t-stat and hit rate after N scored trades). Never propose confidence
     boosts or forcing tiers.
   - Update the skill: add new failure modes to troubleshooting (9b) with the date and evidence,
     and correct or remove entries the record has proved wrong. Open a PR.
   - End with open hypotheses to check on the next run.

Rules: read-only SELECTs are fine. Ask me before any database write (including rejecting stale
rows), merge, deploy, cron change or anything that trades. Never print secrets. Take prices from
market_data_pti or MetaAPI, never from headlines.
```

### 0.1 Queries for step 2 (learn from the record)
```sql
-- Segment record (the edge gate reads the same table)
select source, symbol, timeframe, side, setup_type, trades, shadow_trades, unfilled, wins,
       expectancy_r, t_stat, total_r, avg_cost_r, last_closed_at
from invest.signal_segment_performance
where symbol in ('XAUUSD','XAGUSD','UKOIL','BTCUSD')
order by trades desc;

-- Last 20 scored outcomes
select symbol, side, timeframe, source, status, confidence, r_multiple, exit_reason, scored_at,
       left(ai_summary, 200) as summary
from invest.trade_opportunities
where scored_at is not null and status in ('WON','LOST')
  and symbol in ('XAUUSD','XAGUSD','UKOIL','BTCUSD')
order by scored_at desc limit 20;

-- Calibration: does confidence predict results?
select case when confidence >= 90 then 'S' when confidence >= 80 then 'A'
            when confidence >= 70 then 'B' else 'C' end as tier,
       count(*) as scored, round(avg(r_multiple)::numeric, 2) as avg_r,
       round(avg((status = 'WON')::int)::numeric, 2) as win_rate
from invest.trade_opportunities
where scored_at is not null and status in ('WON','LOST')
group by 1 order by 1;

-- Rejections in the last 24 hours, by gate and symbol
select action, payload_json->>'symbol' as symbol, count(*) as n,
       left(max(payload_json->>'reason'), 160) as example
from invest.audit_log
where action like 'REJECTED_BY_%' and created_at > now() - interval '24 hours'
group by 1, 2 order by n desc;
```

### 0.2 What limits the agents' learning today (21 Dec 2026, checked 24 Dec)
- **Unchanged on 24 Dec 2026:** still 11 scored (7 LOST, 4 EXPIRED, 0 WON), all from agent-day on metals, oil and US30. There is no forex or crypto segment record at all, so a forex or ETH signal has no measured win rate and no expected value yet. Say so; don't borrow one.
- **Thin record:** only 11 signals had ever been scored (6 on the pareto symbols). The go-live gate needs 100 per segment, so most lessons are "not enough data yet". Say so rather than drawing conclusions from a handful of trades.
- **Weekly post-mortem (corrected 22 Dec 2026):** `agent-post-mortem` now runs as `invest-agent-post-mortem` (Saturdays 08:23 UTC; first run 26 Dec 2026). Check `audit_log` for `WEEKLY_POST_MORTEM_GENERATED` with `croReportSent: true` before relying on its calibration.
- **Short, noisy memory:** each agent sees only the last 5 WON, LOST or REJECTED rows for the symbol (`agent-day/index.ts`, "AI MEMORY CALIBRATION"; the same in `agent-swing`). Rejections crowd out real outcomes, and manual-run rows or rows marked `[STALE]` land there too. A better design would feed scored outcomes and the segment stats above into the prompt instead.

---

## 1. Multi-Agent Pipeline Architecture (Trading Central Institutional Standard)

The trading framework operates as a coordinated Hive Mind:

1. **`agent-news` (Macro Scout & Sentiment)**:
   - Polls high-impact economic calendar events (Forex Factory) and live breaking news feeds (Tavily/RSS).
   - Writes macroeconomic calendar context into `system_settings` (`macro_oracle_context`).
   - Evaluates crypto/macro sentiment via LLM and Tavily deep-search verification.
   - Saves macro sentiment context into `market_context` (4-hour TTL) with `macro_bias` (`BULLISH` / `BEARISH`).
   - Wakes up `agent-swing` via HTTP trigger for immediate event-driven technical confluence.

2. **`agent-day` (Intraday M30 Scalper / Momentum & Value Area Trader)**:
   - Evaluates 30-minute charts across 24 global assets (Forex, Indices, Metals, Oil, Crypto, Tech Equities).
   - Utilizes Session VWAP bands, Value Area (POC/VAH/VAL), Daily Pivot Regimes, RSI/MACD divergences, trend channels, and geometric patterns.
   - Detects **Support/Resistance (S/R) Flips** (prior resistance broken and holding as support for LONG, or prior support broken down and acting as resistance for SHORT) with an automatic **+10 confidence bonus**.
   - Enforces the **20-Bar Anticipation Horizon (10 hours for 30m candles)**.
   - Enforces **Target 2 R:R $\ge 1:1.70$** using the Adaptive Pullback Limit Solver.

3. **`agent-swing` (Macro Fibonacci, Chartist & SMC Swing Trader)**:
   - Analyzes 1D and 1W charts for dominant swing ranges, Fibonacci retracements (23.6%, 38.2%, 50%, 61.8%, 78.6%), extensions (127.2%, 141.4%, 161.8%, 200%), and 40-bar trend channels.
   - Algorithmically identifies classical geometric patterns (Triangles, Wedges, Double Tops/Bottoms, Head & Shoulders).
   - Incorporates **S/R Flip Confluence (+10 bonus)** and passes the S-Tier Structural Guard when S/R Flip is confirmed.
   - Consumes pending news sentiment from `agent-news` (injecting a **+20 confidence boost** when technicals align, or a **-30 penalty** when technicals contradict macro).
   - Inherits **Inter-Asset Energy News Correlation** (`UKOIL` $\leftrightarrow$ `USOIL` Brent/WTI $>95\%$ correlation) and **Precious Metals Correlation** (`XAGUSD` $\leftrightarrow$ `XAUUSD`).
   - Checks Weekly/Daily Fib confluence (**+5 confidence bonus**).
   - Applies ICT/SMC institutional footprints (Order Blocks, FVGs, Liquidity Sweeps).
   - Enforces the **20-Bar Daily Horizon (20 trading days = 480 hours)**.
   - Governs invalidations on confirmed daily bar closes.

---

## 2. Prerequisites & Environment Setup

### 2.1 With a local service key
`scripts/call_agents.mjs` needs the production `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_URL` in the root `.env` (never commit it; the repo is public):
```env
SUPABASE_URL="https://gllwpzoiiqajxqznwago.supabase.co"
SUPABASE_SERVICE_ROLE_KEY="<legacy service_role key>"
```

### 2.2 Without local keys (Supabase MCP / SQL)
If you only have SQL access (for example the Supabase MCP `execute_sql` tool), call the agents from inside the database with `pg_net`. The cron secret comes from Vault, so no key ever leaves the server:
```sql
select net.http_post(
  url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
  headers := jsonb_build_object(
    'Content-Type','application/json',
    'x-cron-secret',(select decrypted_secret from vault.decrypted_secrets where name='invest_cron_secret')),
  body := '{"symbols":["XAUUSD","XAGUSD","UKOIL","BTCUSD"],"is_manual":true,"timeframe":"1D"}'::jsonb,
  timeout_milliseconds := 150000) as request_id;
-- one symbol per request keeps each call under the 150 s limit
select id, status_code, left(content::text, 2000) from net._http_response where id = <request_id>;
```
Run `agent-news` (body `{}`) first, then `agent-day` (`"timeframe":"30m"`) and `agent-swing` (`"timeframe":"1D"`). Never select `decrypted_secret` on its own, and never print it.

### 2.3 Data the agents need
- `market_data_pti` must hold recent bars from the VPS. If it is empty, the agents fall back to MetaAPI, which needs the MetaAPI token and a deployed account.
- Check freshness first (the time column is `ts`):
  ```sql
  select symbol, timeframe, count(*) bars, max(ts) last_bar
  from invest.market_data_pti
  where symbol in ('XAUUSD','XAGUSD','UKOIL','BTCUSD') and ts > now() - interval '30 days'
  group by 1, 2 order by 1, 2;
  ```
- Over the weekend, metals, oil, FX and indices stop at Friday's last bar (around 21:30 UTC) until Sunday 22:00 UTC. Only crypto keeps updating. That Friday close is the current price for those symbols; say so in the report.

### 2.4 Run the whole pareto set in one SQL call
Fire one request per agent and symbol; they run in parallel. Then read the results after about two minutes:
```sql
with s as (select decrypted_secret as k from vault.decrypted_secrets where name = 'invest_cron_secret'),
calls as (select * from (values
  ('agent-day','XAUUSD','30m'),('agent-day','XAGUSD','30m'),('agent-day','UKOIL','30m'),('agent-day','BTCUSD','30m'),
  ('agent-swing','XAUUSD','1D'),('agent-swing','XAGUSD','1D'),('agent-swing','UKOIL','1D'),('agent-swing','BTCUSD','1D')) v(agent, sym, tf))
select c.agent, c.sym, net.http_post(
  url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/' || c.agent,
  headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',(select k from s)),
  body := jsonb_build_object('symbols', jsonb_build_array(c.sym), 'is_manual', true, 'timeframe', c.tf),
  timeout_milliseconds := 150000) as request_id
from calls c;
-- then: select id, status_code, left(content, 1800) from net._http_response where id between <first> and <last> order by id;
```

### 2.5 Check the news input before trusting it
`agent-news` writes `MACRO_SCOUT` rows into `market_context` with a 4-hour TTL, or 12 hours when the same symbol and bias were already seen twice in the last 24 hours (a running theme). A run with no live row gets no news boost:
```sql
select symbol, created_at, expires_at, macro_bias, left(narrative, 200)
from invest.market_context
where agent_persona = 'MACRO_SCOUT' and expires_at > now()
order by created_at desc;
```
- `agent-news` returning `"processed": []` with `skipped_stale_headlines` > 0 is normal on weekends: nothing new was high-impact enough.
- Social posts (Instagram, Facebook, X and similar) are excluded at the Tavily query and by `isSocialSource` (`packages/core/news-quality.ts`); the response's `skipped_social_headlines` counts them. Rows from before Dec 2026 may still come from such posts.
- `agent-news` macro-rule trades go through the same edge gate as the other agents. With `SCOUT_DRY_RUN=true` they are always shadow.
- `agent-news` writes `MACRO_SCOUT` only for catalysts with confidence >= 85, so a quiet day has none. On a qualifying catalyst it also pings `agent-swing` for that symbol by itself; check `audit_log` before firing a second swing run.
- The managed `raine-news` agent (weekdays, hourly at :07 from 06:07 to 20:07 UTC) writes a per-symbol read as `agent_persona = 'NEWS_ANALYST_SHADOW'`. It is shadow input: the agents do not read it yet, and it is hidden from customers. Read it next to `MACRO_SCOUT` before reasoning about news:
```sql
select symbol, created_at, macro_bias, left(narrative, 300)
from invest.market_context
where agent_persona = 'NEWS_ANALYST_SHADOW' and created_at > now() - interval '6 hours'
order by created_at desc;
```
- `market_context` columns: `id, symbol, agent_persona, timeframe, created_at, expires_at, key_levels, macro_bias, invalidation_price, narrative, trace_id`. There is no `confidence` column; confidence lives in the narrative text.
- Instrument prices differ from the prices quoted in news. `UKOIL` is the broker's Brent CFD and can sit a dollar or more away from the front-month futures price in headlines (for example 88.12 vs about 90.6 on 21 Dec 2026). Use `market_data_pti` prices for levels, never headline prices.

---

## 3. Execution Commands & Scripts

### 3.1 Full Multi-Asset Pipeline Run
Executes the entire 24-asset roster across news, intraday, and swing tiers:
```bash
node scripts/call_agents.mjs
```

### 3.2 Targeted Symbol Execution (with Automatic Alias Mapping)
Runs `agent-news`, `agent-day`, and `agent-swing` specifically for target symbol(s). Common aliases like `UKOI` $\to$ `UKOIL`, `GOLD` $\to$ `XAUUSD`, `SILVER` $\to$ `XAGUSD`, `BTC` $\to$ `BTCUSD` are automatically resolved:
```bash
node scripts/call_agents.mjs --symbol XAUUSD,XAGUSD,BTCUSD,UKOIL --timeframe 1D --hours 24 --is_manual
```

### 3.3 Deep Diagnostic Audit
Performs a deep diagnostic scan across database health, MT5 connections, and recent trade logs:
```bash
node temp/deep_agent_audit.mjs
```

---

## 4. Market Hours & Rollover Behavior

- **Forex / Metals / Commodities Rollover & Weekend Gates**:
  - Financial markets experience daily broker settlement rollover between 22:00 and 23:00 UTC, and weekend closure from Friday 22:00 UTC to Sunday 22:00 UTC.
  - `packages/core/market.ts` flags non-crypto assets as closed during these windows to protect execution from extreme spread widening.
  - **Manual Structural Analysis Override**: When inspecting or backtesting setups on demand (including weekends), pass `--manual` / `--is_manual` or `{ "is_manual": true }` in the request body. Both `agent-day` and `agent-swing` will bypass the market closed filter to evaluate structural Fibonacci and chartist levels.
  - **Data Cache Depth Protection**: `fetchPaperBars` enforces a minimum 50-bar depth requirement on database caches (`market_data_pti` and resampled candles). If cached data has $< 50$ bars, it automatically falls back to MetaAPI to ensure full 100+ bar lookbacks for accurate Fibonacci swing calculations.

---

## 5. Signal Tier Classification & Institutional Confluence Standards

Signals are graded based on calibrated confidence scores:

| Tier | Confidence Score | Confluence Requirements | Target 2 R:R Benchmark | Execution Sizing |
| :--- | :--- | :--- | :--- | :--- |
| **S-Tier** | **90 – 100** | Multi-timeframe Fib overlap + S/R flip or SMC Order Block/FVG mitigation + Macro News Alignment (+20) + Trend Channel / Reversal Pattern. | **$\ge 1:1.75$** | **High / 3.0x Multiplier** |
| **A-Tier** | **80 – 89** | Key Fib level (50% / 61.8% / 78.6%) + RSI/MACD divergence + Candlestick confirmation (Piercing Line, Harami, Pinbar) + Channel boundary. | **$\ge 1:1.70$** | **Standard 1.0x Sizing** |
| **B-Tier** | **70 – 79** | Single-timeframe setup, mean-reversion boundary fade, or moderate momentum breakout with volume surge. | **$\ge 1:1.50$** | **0.5x Conservative Sizing** |
| **C-Tier / Rejection** | **< 70** | Mid-range chop, anemic breakout volume, conflicting divergence, or guardrail failure. | **N/A** | **Sideline / Rejected** |

---

## 6. Origination Risk Governor & Contract Sizing Matrix

To safeguard capital from outsized dollar drawdowns on volatile instruments, the engine enforces the **3.0% Max Capital Risk Cap ($33.00 on $1,100 base equity)** at minimum 0.01 lot size:

$$\text{Max Allowable Stop Distance} = \frac{\$33.00}{0.01 \times \text{Point Value USD}}$$

### Contract Sizing Table ($1,100 Base Capital):
- **`USOIL` / `UKOIL`**: Contract Size = $1,000\text{ bbl}$ $\implies 0.01\text{ lot} = 10\text{ bbl} \implies \$10.00\text{ per } \$1.00\text{ move}$. Max stop distance $= \$3.30$.
- **`XAUUSD`**: Contract Size = $100\text{ oz}$ $\implies 0.01\text{ lot} = 1\text{ oz} \implies \$1.00\text{ per } \$1.00\text{ move}$. Max stop distance $= \$33.00$.
- **`BTCUSD`**: Contract Size = $1\text{ BTC}$ $\implies 0.01\text{ lot} = 0.01\text{ BTC} \implies \$0.01\text{ per } \$1.00\text{ move}$. Max stop distance $= \$3,300.00$.
- **`XAGUSD`**: Contract Size = $5,000\text{ oz}$ $\implies 0.01\text{ lot} = 50\text{ oz} \implies \$50.00\text{ per } \$1.00\text{ move}$. Max stop distance $= \$0.66$.
- **`Forex (USD Pairs)`**: Contract Size = $100,000$ $\implies 0.01\text{ lot} = \$0.10\text{ per pip}$. Max stop distance $= 330\text{ pips}$.

When raw ATR stop distance exceeds the cap, the **Adaptive Limit Anchoring** engine recalculates the entry to a pullback limit price within a $0.25\times\text{ATR}$ buffer.

---

## 7. Analyzing Generated Signals via Supabase

Query the `trade_opportunities` table to review the details of all recent signals:

```sql
SELECT 
    id, 
    symbol, 
    side, 
    status, 
    timeframe, 
    confidence, 
    entry_plan_json->>'order_type' AS order_type,
    entry_plan_json->>'price' AS entry_price, 
    entry_plan_json->>'max_holding_bars' AS max_holding_bars,
    stop_plan_json->>'stop' AS stop_loss, 
    take_profit_json->>'tp1' AS tp1,
    take_profit_json->>'tp2' AS tp2,
    take_profit_json->>'tp3' AS tp3,
    take_profit_json->>'tp' AS primary_tp, 
    ai_summary, 
    ai_risks, 
    created_at,
    source,
    edge_shadow,
    published_at
FROM invest.trade_opportunities
WHERE created_at >= NOW() - INTERVAL '24 hours'
ORDER BY confidence DESC;
```

---

## 8. How to Optimize the Agents for S-Tier Signal Generation

1. **Leverage News-Technical Confluence (`agent-news` -> `agent-swing`)**:
   - When high-impact catalysts fire in `agent-news` (e.g. Geopolitical Middle East escalations, OPEC+ supply cuts, `$3.8B Bitcoin ETF inflows`, Fed dovish/hawkish shifts), ensure the news sentiment is written to `market_context` with `confidence >= 85`.
   - `agent-swing` and `agent-day` detect this pending sentiment (or correlated peer context like `USOIL` $\leftrightarrow$ `UKOIL`, `XAUUSD` $\leftrightarrow$ `XAGUSD`) and apply an immediate **+20 confidence boost**, elevating 75-84 confidence technical setups into the 95-100 S-Tier bracket.

2. **S/R Flip & Golden Pocket Alignment**:
   - Confluence between a prior Resistance turned Support zone (S/R flip), RSI Oversold/Bullish divergence, and the 50.0% / 61.8% Fibonacci zone delivers optimal institutional S-Tier setups.
   - For overextended markets, use the **Adaptive Pullback Limit Solver** to ensure entry prices guarantee $\ge 1:1.75$ R:R to Target 2.

3. **Multi-Timeframe Weekly/Daily Fibonacci Convergence**:
   - Assets where the Daily Fib overlaps the Weekly Fib within 0.3% receive an automatic **+5 confidence boost**. Scanning broad cross-pairs (`UKOIL`, `BTCUSD`, `USDJPY`, `XAUUSD`, `EURJPY`, `GBPJPY`, `AUDUSD`) maximizes institutional confluence frequency.

4. **Crypto-Specific Weekend & ETF Flow Directives**:
   - During weekend trading (Saturday/Sunday), crypto volume is naturally 40-60% lower than weekday FX/TradFi benchmarks. The agents apply dynamic volatility scaling rather than rejecting setups due to low volume or low ADX.
   - Institutional ETF accumulation establishes a structural valuation floor, prioritizing pullback limit orders at Order Blocks/FVGs.

5. **ATR-Calibrated Breathing Room for Metals & Commodities**:
   - For Crude Oil (`UKOIL`/`USOIL`), Gold (`XAUUSD`), and Crypto (`BTCUSD`), ensure stop losses are placed with at least a $1.0\times\text{ATR}$ to $1.25\times\text{ATR}$ buffer below the structural pivot to prevent premature wick stop-outs before impulsive expansion towards Target 2 / Target 3.

---

## 9. S-Tier Signal Recovery & Mathematical Profitability Playbook

When an asset fails to achieve S-Tier confidence (e.g. confidence < 75 due to mid-range chop or overhead resistance), apply the following institutional recovery protocols:

1. **Adaptive Limit Pullback Anchoring (Discount Entry)**:
   - Instead of rejecting mid-range chop, anchor a Limit Order at the nearest structural support / 61.8% Golden Pocket Fib or LTF Fair Value Gap (FVG). This compresses stop-loss distance and expands R:R to $> 1:3.0$, elevating the setup into S-Tier.
2. **Breakout Buy Stop Anchor (Momentum Expansion)**:
   - Place a Buy Stop 0.25x ATR above the contested resistance ceiling with volume surge verification to capture impulsive expansion towards Target 2 / Target 3.
3. **Calculating Institutional Trade Profitability ($EV$)**:
   - Calculate Expected Value: 
     $$EV = (P_{\text{win}} \times \text{TP2/TP3 Reward USD}) - (P_{\text{loss}} \times \text{Risk USD})$$
   - **UKOIL Contract Mathematics (0.01 lot = 10 barrels = $10.00 / $1.00 move)**:
     * Point Value = $\$10.00\text{ per } \$1.00\text{ move}$.
     * Example Buy Limit @ $\$93.96$, SL @ $\$89.37$ (Risk Distance = $\$4.60 \implies \$46.00\text{ risk}$), TP2 @ $\$102.01$ (Reward Distance = $\$8.05 \implies \$80.50\text{ reward}$), TP3 @ $\$112.34$ (Reward Distance = $\$18.38 \implies \$183.80\text{ reward}$).
     * At $75\%$ Win Probability (S-Tier standard):
       $$EV_{\text{TP2}} = (0.75 \times \$80.50) - (0.25 \times \$46.00) = \$60.38 - \$11.50 = +\$48.88\text{ per trade}$$
       $$EV_{\text{TP3}} = (0.75 \times \$183.80) - (0.25 \times \$46.00) = \$137.85 - \$11.50 = +\$126.35\text{ per trade}$$
    - **XAUUSD Contract Mathematics (0.01 lot = 1 oz = $1.00 / $1.00 move)**:
      * Point Value = $\$1.00\text{ per } \$1.00\text{ move}$.
      * Example S-Tier Buy Limit @ $\$4,425.00$, SL @ $\$4,384.00$ (Risk Distance = $\$41.00 \implies \$41.00\text{ risk}$), TP1 @ $\$4,546.87$ (Reward Distance = $\$121.87$), TP2 @ $\$4,728.30$ (Reward Distance = $\$303.30 \implies \$303.30\text{ reward}$), TP3 @ $\$4,900.00$ (Reward Distance = $\$475.00 \implies \$475.00\text{ reward}$), R:R = $1:7.40\text{ to }1:8.28$.
      * At $75\%$ Win Probability (S-Tier Fib floor + macro alignment):
        $$EV_{\text{TP2}} = (0.75 \times \$303.30) - (0.25 \times \$41.00) = \$227.48 - \$10.25 = +\$217.23\text{ per trade}$$
        $$EV_{\text{TP3}} = (0.75 \times \$475.00) - (0.25 \times \$41.00) = \$356.25 - \$10.25 = +\$346.00\text{ per trade}$$
    - **BTCUSD Contract Mathematics (0.01 lot = 0.01 BTC = $0.01 / $1.00 move)**:
      * Point Value = $\$0.01\text{ per } \$1.00\text{ move}$.
      * Example S-Tier Swing Buy Market @ $\$79,543.35$, SL @ $\$76,711.34$ (Risk Distance = $\$2,832.01 \implies \$28.32\text{ risk USD}$), TP1 @ $\$83,366.56$ (Reward Distance = $\$3,823.21 \implies \$38.23\text{ reward}$), TP2 @ $\$86,198.57$ (Reward Distance = $\$6,655.22 \implies \$66.55\text{ reward}$), TP3 @ $\$90,413.70$ (Reward Distance = $\$10,870.35 \implies \$108.70\text{ reward}$), R:R = $1:2.35$ to TP2, $1:3.84$ to TP3.
      * At $75\%$ Win Probability (S-Tier standard):
        $$EV_{\text{TP2}} = (0.75 \times \$66.55) - (0.25 \times \$28.32) = \$49.91 - \$7.08 = +\$42.83\text{ per 0.01 lot}$$
        $$EV_{\text{TP3}} = (0.75 \times \$108.70) - (0.25 \times \$28.32) = \$81.53 - \$7.08 = +\$74.45\text{ per 0.01 lot}$$
      * Account Risk Efficiency: Excellent ($<\$30$ risk on $\$1,100$ equity, yielding $>+2.35R$).

    - **XAGUSD Contract Mathematics (0.01 lot = 50 oz = $50.00 / $1.00 move)**:
      * Point Value = $\$50.00\text{ per } \$1.00\text{ move}$.
      * Maximum Allowable Stop Distance to stay under $3.0\%$ capital cap ($\$33.00$):
        $$\text{Max Allowable SL Distance} = \frac{\$33.00}{\$50.00} = \$0.66$$
      * Example S-Tier Buy Limit @ $\$66.45$, SL @ $\$65.57$ (Risk Distance = $\$0.88 \implies \$44.00\text{ risk}$).
      * **Volume Allocation Intervention**: Because $\$44.00 > \$33.00$, the Execution Desk rejects the order with `Execution Skipped: No volume allocated (10% Account Blowout Protection hard cap reached)`.
      * **The Fix**: The Adaptive Pullback Limit Solver must compress entry closer to the support pivot: Buy Limit @ $\$66.23$, SL @ $\$65.57$ (Risk Distance = $\$0.66 \implies \$33.00\text{ risk}$), TP2 @ $\$67.92$ (Reward Distance = $\$1.69 \implies \$84.50\text{ reward}$, R:R $= 1:2.56$).
      * At $75\%$ Win Probability:
        $$EV_{\text{TP2}} = (0.75 \times \$84.50) - (0.25 \times \$33.00) = \$63.38 - \$8.25 = +\$55.13\text{ per 0.01 lot}$$

    - Prioritize capital allocation to setups with $EV > 1.0R$ and asymmetric upside multipliers.

---

## 9a. Evidence-first publishing (since PR #99)

- `SIGNAL_PUBLISH_MODE` (function secret, default `evidence`) decides what goes public. Agent signals from a segment (source + symbol + timeframe + side) without a proven scored record are stored with `edge_shadow = true` and `PENDING_APPROVAL`, then scored like any other signal. The audit log records `SIGNAL_SHADOWED_BY_EDGE_GATE`.
- The `invest_stamp_published` trigger sets `published_at` only when a row becomes `APPROVED`. The track record and landing page count published rows only.
- "Proven" for an agent segment means the full go-live gate: 100+ scored trades, expectancy >= 0.10R, t >= 2. `SIGNAL_PUBLISH_MODE=off` shadows everything.
- `rule-signals` (daily Donchian, `source = 'rule-donchian'`) publishes as `APPROVED` with `[A-Tier] [RULE]` only on symbols listed in `RULE_TREND_SYMBOLS`, and only when no other published idea is live on the symbol or its correlated group and side. Since 20 Dec 2026 the list is empty (owner's decision), so every rule signal, gold included, is shadow only. Audit actions: `RULE_SIGNAL_PUBLISHED`, `RULE_SIGNAL_SHADOWED`.
- Execute-only (since 21 Dec 2026): with the `EXECUTE_TIERS` function secret set (for example `S,A`), a shadow signal whose confidence makes it S (>= 90) or A (>= 80) is stored as `APPROVED` with `edge_shadow = true`. The APPROVED trigger sends it to `agent-trade`, which trades it on the MetaAPI account for funded, live-execution users, but it is never published: no `published_at`, no Telegram broadcast, hidden from customers by RLS (migration invest_21), and scored as shadow. Audit action: `SIGNAL_EXECUTE_ONLY`; `ai_risks` starts with `[EXECUTE-ONLY]`. It also needs `auto_trading_enabled = true` and a funded `user_risk_settings` row. Unset `EXECUTE_TIERS`, `SIGNAL_PUBLISH_MODE=off` or `auto_trading_enabled = false` all stop it. Manual runs never execute.
- Manual runs skip this gate entirely (see the warning at the top), so they never test it. To check the gate, read a scheduled run's results.
- A tier label is not evidence. A signal earns trust from the scored record (`packages/core/track-record.ts`, 30 scored before any numbers are shown), not from its confidence score.

## 9b. Troubleshooting: zero signals

1. **Every rejection reads "Claude declined this request (refusal)"**:
   - Claude returned `stop_reason: "refusal"`, which `packages/core/llm/claude.ts` raises as `LlmRefusalError`.
   - Cause: the evaluation prompts in `agent-swing` and `agent-day` contain coercive directives ("You MUST originate S-Tier and A-Tier trades", "Do NOT look for reasons to reject", "DO NOT REJECT") inside a trading-decision request.
   - Fix it in code: remove those directives, let the model reject freely, and compute tiers deterministically.
   - Short-term workaround: retry on the other provider (`AI_PROVIDER=openai`) or catch `LlmRefusalError` and fall back per call.
   - Do not "solve" it by adding more pressure to the prompt.
2. **Every rejection reads "No funded PAMM users found"**: the signal was generated, but `agent-trade` had no one to execute for. That is the expected safe state before launch.
3. **Empty `market_data_pti`**: the VPS feed is down. Fix the feed rather than trading on web prices.
4. **News quality**: `agent-news` can ingest stale headlines (months old), quiz or junk titles, and contradicting biases for the same symbol (for example XAUUSD BULLISH and BEARISH in one run). Check `market_context` before trusting a +20 news boost.
5. **Weekend manual runs on closed markets**: the model sees Friday's last bar and reasons as if it were "Friday off-hours", with "weekend gap risk inside the 10-hour window". The snapshot doesn't tell it the current time or when the market reopens. Expect C-Tier rejections for metals and oil between Friday 22:00 and Sunday 22:00 UTC. Run them after the Sunday open instead.
6. **Assumed macro**: the `agent-day` metals rule forbids longs "if agent_context, macro headlines, or HTF trend reflect a strong USD or hawkish Fed". With no live news, the model reads a bearish HTF trend as "hawkish Fed", so the rule turns into "no metals longs in a downtrend". Check the rejection text for macro claims that no `market_context` row supports.
7. **Swing rejections now carry the proposal**: `agent-swing` returns the rejected `proposal` (side, entry, stop, TPs, Fib level, structure) in the response body. Read it from `net._http_response` (kept about 6 hours) rather than the function logs.
8. **All four pareto symbols in one daily downtrend** (price < SMA20 < SMA50 < SMA100) and in the bottom quarter of the 60-day range: counter-trend longs are vetoed, and with-trend shorts sit right on support. "No trade" is the correct output there.

9. **Manual runs block scheduled runs**: a manual run (`is_manual: true`) stores its signal as `PENDING_APPROVAL` and skips the edge gate. Until that row expires, the concentration and one-idea-per-symbol rules make scheduled `agent-day`/`agent-swing` runs reject the same symbol and its correlated group ("Concentration limit: ..."). Say so when reporting manual results, and reject the row if scheduled runs should take over.
10. **Tier label contradicts the reasoning**: the model can write `[S-Tier]` in the summary while the text says "confidence is held to B-tier" (seen on BTCUSD, 21 Dec 2026, confidence 95). Read the reasoning, and treat the label as unverified until tiers are computed deterministically.
11. **"Trend agreement" rejections**: signal discipline rejects shorts when the HTF trend is bearish but the intraday trend reads `BULLISH_PULLBACK` (and the mirror for longs). That is by design (sell after the pullback ends), but it removes most with-trend pullback entries. Count these in `audit_log` (`REJECTED_BY_SIGNAL_DISCIPLINE`) before concluding the AI found nothing.
12. **"Macro Blackout Window ... US cash open" on BTCUSD/ETHUSD**: crypto is paused ±30 min around 09:30 New York, which is 14:00–15:00 UTC in winter and 13:00–14:00 UTC in summer (`packages/strategy/news-windows.ts`, DST-aware). Manual runs do not bypass it. Plan crypto runs outside that window. `net.http_post` is queued, so check when a request really ran with `select id, created from net._http_response` before calling a blackout a bug.
13. **Swing "Consolidation / CHOP without clear edge" with no proposal**: when the model returns no side, there is no `proposal` to read (item 7 only applies when a side was proposed). Check the daily structure yourself (price vs SMA20/50/100 and the 60-day range, below) before concluding.
14. **Manual-run rows block live execution**: with execute-only live, a manual `PENDING_APPROVAL` row on a symbol also fills the 2-per-symbol pyramiding limit and the USD-exposure count, so scheduled S/A signals on that symbol and its group are rejected (seen 21 Dec 2026: "Maximum pyramiding capacity reached (2 trades active for BTCUSD)" from two manual rows). After a manual run, ask the owner whether to mark its rows `REJECTED`.

15. **The model flags its own snapshot as inconsistent**: read the rejection text for "data is unreliable" or "internally inconsistent". Seen 21 Dec 2026: XAGUSD `in_value_area = true` while price was below VAL, narratives quoting a stale price, and on UKOIL a double top still flagged after price closed above both peaks, plus a liquidity directive saying "HTF bearish" while `htf_trend = CHOP`. These are snapshot-builder bugs in `agent-day`; report them, because the model rightly refuses to trade on them.
16. **Account size decides what gets generated, not just what trades** (corrected 21 Dec 2026): `agent-day` and `agent-swing` call `validateAccountStopBounds` with the live master capital and `risk_per_trade_pct` before the AI, so at about $621 and 1% (about $6.21) a 0.01 lot stop may be at most about $6.21 on XAUUSD, $0.124 on XAGUSD, $0.621 on UKOIL and $621 on BTCUSD. Wider ideas are rejected as `REJECTED_BY_DETERMINISTIC_FILTER` ("Account-Aware Stop Bound exceeded") and never become signals, for Pro subscribers either. In the 24 hours to 21 Dec 20:00 UTC this rejected XAGUSD 5 times, BTCUSD 5 and UKOIL 3. Forex majors ($0.10 per pip at 0.01 lot, so about 60 pips) and tight intraday oil stops are what fits.

17. **Scored record, 21 Dec 2026: 7 scored, 0 wins.** By tier: S 2 (avg −1.07R), A 3 (−0.76R), B 2 (−0.86R), so confidence does not yet predict results. Five of the seven were `agent-day` 30m shorts on XAUUSD/XAGUSD with "HTF bearish, MTF chop" (XAUUSD 30m SHORT segment: 4 trades, −0.69R, t −2.77), mostly `STOP_INTRABAR` near the bottom of the 10-day range. Costs took 0.06–0.17R per trade. Until the record says otherwise, treat with-trend 30m shorts into range support in chop as unproven, and re-check this segment on every run.
18. **agent-news can file a headline under the wrong symbol**: on 21 Dec 2026 17:55 UTC a `MACRO_SCOUT` row for UKOIL (BULLISH, "Tavily Verified") came from "Bitcoin falls toward $45K as Iran vows to break US naval blockade". Check that the headline is about the symbol before counting it as news input.
19. **Metals and oil cache stops in the late session**: `agent-day` skips non-crypto from 18:30 to 22:00 UTC, and the cache is refreshed by agent fetches, so XAUUSD/XAGUSD/UKOIL 30m bars in `market_data_pti` stop around 17:30 while BTCUSD stays current. That is not a feed failure; check the `MetaApi candles failed` warnings in the function logs before calling it one.
20. **Stale manual rows block the opposite side too**: on 21 Dec 2026 the "Sibling Agent Conflict Shield" rejected BTCUSD 12 times because of an old manual `agent-swing` SHORT row (`0e23dca0…`). Add this to item 14 when deciding whether to reject manual rows.

21. **Swing forex never fits a small account** (22 Dec 2026): the 22:20 UTC `fx-majors-close` and `fx-crosses-close` runs put daily stops 120-280 pips from entry (EURUSD 0.028, USDCHF 0.022, USDCAD 0.026, AUDUSD 0.018, NZDUSD 0.012), which is $12-28 at 0.01 lot against a $5.83 cap on $583. Six of seven majors were rejected for the stop bound; the seventh (USDJPY) failed R:R. One daily ATR is 37-63 pips on the majors, so even a one-ATR swing stop barely fits. Below about $3,000, treat `agent-swing` forex as analysis only and look to `agent-day` 30m for forex trades (a 1.5x 30m ATR stop is 5-11 pips, under $1.10 at 0.01 lot).
22. **BTCUSD 30m stops can outgrow the cap when BTC is volatile** (22 Dec 2026): with a 30m ATR of about $590, a 1.5x ATR stop is $885, which is $8.85 at 0.01 lot against $5.83. ETHUSD (30m ATR about $17, so $0.26 at 0.01 lot) still fits. Work out `1.5 x ATR14(30m) x 0.01 x contract size` before calling a crypto rejection a bug.
23. **No forex news coverage** (22 Dec 2026): `raine-news` (`NEWS_ANALYST_SHADOW`) writes only XAUUSD, XAGUSD, BTCUSD and ETHUSD, and `MACRO_SCOUT` had no live forex row. A forex signal has no news input apart from the ForexFactory calendar. Say so in the report rather than inferring a catalyst. Fix: the `raine-news-fx-hourly` deployment (weekdays :37) adds `NEWS_ANALYST_SHADOW` rows for the seven majors once it is applied; check for them before repeating this finding. They are shadow input: the agents don't read them yet.
24. **The pre-AI stop check quotes the wrong account**: `validateGlobalSignal` (`packages/strategy/agent-risk.ts`) calls `validateAccountStopBounds` with `DEFAULT_PORTFOLIO_CAPITAL` ($5,000) and the default 2%, so its `REJECTED_BY_RISK_PRE_AI` messages read "$100.00 on $5000" (seen 22 Dec 2026 on XAUUSD, XAGUSD and UKOIL). It is looser than the live-capital check that follows in `agent-day`/`agent-swing`, so it causes no false rejections, but don't read account size from those messages. Fixed 23 Dec 2026: the check was removed (the live-capital checks decide), so these messages should stop; one seen after that date means the deploy didn't land.
25. **Don't fire manual forex `agent-day` runs between 22:00 and 06:00 UTC**: the Asian-session skip (`packages/strategy/analyst-gates.ts`) applies only to scheduled runs (`!isManual`), so a manual run reads 30m bars in the thinnest market of the day. It also fills memory and the per-symbol limits that the 06:06 scheduled run needs. Wait for the scheduled `invest-agent-day-fx-majors` (:06/:36) and `-fx-majors-2` (:11/:41) runs from 06:00 UTC.

26. **USDJPY "Bank of Japan intervention" veto on every run** (24 Dec 2026): `validateCentralBankIntervention` (`packages/strategy/agent-risk.ts`) joins every stored headline (`macro_oracle_context` plus `macro_scout_processed_news`, about 30 KB) into one string and tests loose patterns such as `/japan.*currency.*warn/` and `/yen.*intervention/`, so words from unrelated headlines can combine into a match. agent-day also passes `LONG` when the 30m trend is CHOP. It rejected USDJPY 11 times, hourly, from 23 Dec 11:36 to 24 Dec 10:36 UTC, while raine-news described only "intervention risk" near 162. At 11:00 no stored text matched any pattern, so the trigger was a headline that has since rotated out. The 11:06 run then logged `[Pre-AI Guard] Cached skip for USDJPY: Already isolated within this 30m candle` and wrote no rejection, so a scheduled run can also skip a symbol silently after a veto; look for that line in the function logs. Before believing this rejection, look for a real intervention or MoF-warning story from two publishers. It also hides the real reason: USDJPY's 30m trend was CHOP, so trend agreement would have stood aside anyway. **Fixed 24 Dec 2026 11:14 UTC (PR #189):** patterns now match within one headline (`packages/strategy/intervention-regime.ts`), a BoJ rate hike no longer counts, the rejection quotes the headline that matched, and agent-day skips the check when the 30m trend is CHOP. The SNB and hawkish-Fed metals checks match per headline too. A veto after that time names its headline: check it against two publishers. An old-style message ("Active Bank of Japan currency intervention regime detected") after that time means the deploy didn't land.
27. **Swing entries ignore the structure the model cites** (24 Dec 2026): the "Trading Central Adaptive Levels" entry replaces the model's structural entry while the stop stays above (or below) the structure, so R:R collapses. EURUSD: entry 1.06933 vs the 1.0717 channel line it cites, TP2 R:R 1.22. USDCAD: entry 1.43532 vs the 38.2% zone at 1.428, R:R 1.18. GBPJPY: entry 206.815 vs the 208.1-208.6 zone, R:R 0.47. All three fail agent-swing's 1:1.50 TP2 floor whatever the account size. Compare `entry` with `structural_confirmation` in the swing `proposal` before calling a stop-bound rejection the only blocker. **Fixed 27 Dec 2026** (`swingStructuralEntry`): three steps moved the entry off the cited level (an LTF order block within 3% replaced it, "Limit Clamping" pulled any limit to 0.15 daily ATR from the price, and Trading Central kept limits only within 1 ATR). A cited limit within 2 daily ATRs now stays the entry; one on the wrong side, beyond the stop or further away rejects the plan. Look for `[Structural Entry]` in agent-swing logs.
28. **Raising risk to 2% does not unlock swing forex** (24 Dec 2026, corrects the reading of item 21): at $644 and 2% ($12.88), the EURUSD ($9.67) and USDCAD ($10.33) swing stops fit the bound but fail R:R (item 27). On the agent-day side, a 1.5x 30m ATR forex stop costs only $0.48-1.18 at 0.01 lot, so 30m forex is never account-limited at this size; trend agreement and the spread guard decide it.
29. **Holiday-week trend disagreement is a correct "no trade"** (24 Dec 2026): 270 `REJECTED_BY_SIGNAL_DISCIPLINE` in 24 hours. The daily trend had the dollar up (USDCAD, USDCHF, USDJPY daily stacks UP; EURUSD, GBPUSD, AUDUSD DOWN), while the 30m trend showed a dollar pullback on the US-China truce (AUDUSD, NZDUSD, BTCUSD, ETHUSD 30m BULLISH_TREND against a BEARISH daily). Forex 30m ATRs were 4-8 pips, so the EURUSD spread guard (spread 0.00018 vs ATR 0.0007, 25%) also fired 8 times. Count these before concluding a filter is broken; the record has no forex trades to say the rule is too strict.

Tradable set for a small account (about $500-1,000 at 1-2%): the forex majors on `agent-day` 30m and ETHUSD 30m; BTCUSD 30m only while its 30m ATR is under about cap / 0.015 (about $390 at $583). Metals, oil, indices and all swing forex are analysis-only at this size.

Quick daily structure check for the pareto set:
```sql
with d as (select symbol, ts, h, l, c, row_number() over (partition by symbol order by ts desc) rn
  from invest.market_data_pti where timeframe = '1d' and symbol in ('XAUUSD','XAGUSD','UKOIL','BTCUSD') and ts > now() - interval '200 days')
select symbol, round(avg(c) filter (where rn <= 20)::numeric, 3) sma20, round(avg(c) filter (where rn <= 50)::numeric, 3) sma50,
  round(avg(c) filter (where rn <= 100)::numeric, 3) sma100, max(h) filter (where rn <= 60) hi60, min(l) filter (where rn <= 60) lo60,
  round(avg(h - l) filter (where rn <= 14)::numeric, 3) avg_range14
from d group by symbol;
```

> [!CAUTION]
> Sections 8, 9 and 15-30 describe ways to "elevate" setups into S-Tier: limit-order re-anchoring, +20 boosts and solver tricks. Moving the entry improves R:R, but it does not make a setup more likely to work, and an unfilled limit order earns nothing. Treat S-Tier as earned confluence (trend + level + catalyst aligned) and never as a target to optimise towards.

## 10. Operational Best Practices & Pipeline Optimization

1. **Edge Function Batching (150s Timeout Guard)**:
   - Always run `agent-day` and `agent-swing` in chunked symbol batches (e.g. 5-8 symbols per HTTP POST) when querying the full 24-asset roster to prevent exceeding the Supabase Edge Function 150-second execution limit.
2. **Multi-Provider LLM Resilience & Token Bounds**:
   - All agents call the LLM through `packages/core/llm/`, switched by the `AI_PROVIDER` secret (`claude` default with `ANTHROPIC_API_KEY`; `openai` with `OPENAI_API_KEY` or Azure OpenAI). If one provider runs out of credits, set `AI_PROVIDER` to the other. Claude requests also use Anthropic server-side fallbacks.
   - For Responses API and structured tool calls, ensure `max_output_tokens >= 800` to prevent JSON response truncation (`Unterminated string in JSON`) on verbose multi-target mathematical proofs.
3. **Session Filter Overrides for Manual Audits**:
   - Pass `--is_manual` or `{ "is_manual": true }` to evaluate structural Fibonacci, chartist patterns, and S/R flips during Asian session or weekend rollover without being blocked by execution session filters or portfolio heat caps.
4. **Origination Risk Governor Dynamic ATR Calibration**:
   - For high-volatility commodities and metals (`XAUUSD`, `XAGUSD`, `UKOIL`, `USOIL`), calibrate the maximum permissible entry offset buffer to `Math.max(dailyAtr * 0.50, currentPrice * 0.005)`. When raw stop loss exceeds the 3% capital cap, this allows the adaptive limit solver to safely compress the stop without prematurely rejecting valid institutional swing setups.
5. **Multi-Agent Inter-Asset Context Routing**:
   - `agent-news` writes high-impact catalysts into `market_context` with a 4-hour TTL. `agent-swing` and `agent-day` automatically consume this context and inherit correlated peer sentiment (`UKOIL` $\leftrightarrow$ `USOIL`, `XAGUSD` $\leftrightarrow$ `XAUUSD`, `EURUSD` $\leftrightarrow$ `USDCHF` inverse) to grant +20 confidence boosts.
6. **Crypto Spread Guard Handling (`SPREAD_TOO_WIDE`)**:
   - During crypto volatility spikes or broker roll-over, MT5 spreads for `BTCUSD` can widen (e.g. 275 points). If an S-Tier signal encounters `Execution Failed: SPREAD_TOO_WIDE:275.0`, configure the VPS execution bridge to:
     * Convert the order to a passive Limit Order resting outside the current bid/ask spread.
     * Expand the broker maximum spread tolerance filter for crypto pairs from 150 points to 350 points in `agent-risk.ts`.
7. **Dual Momentum Divergence Exhaustion Handling (e.g. Oil Parabolic Breakouts)**:
   - When an asset explodes on geopolitical news (e.g. Brent Crude `UKOIL` surging to $100), `agent-day` may flag `Dual Momentum Divergence Conflict (RSI REGULAR_BEARISH & MACD REGULAR_BEARISH)`.
   - Chasing market orders into dual bearish divergence has a low expected value. Instead of rejecting the trade entirely, the pipeline should originate an **Adaptive Pullback Limit Order** anchored at the confirmed S/R flip level ($95.62 – $96.15) or FVG discount zone, capturing the secondary expansion wave with $\ge 1:2.0$ R:R.
8. **Intraday vs. Swing Timeframe Decoupling**:
   - In `scripts/call_agents.mjs`, timeframe flags are now decoupled: `agent-day` is locked to intraday M30 resolution (`30m`), while `agent-swing` processes macro swing charts (`1D`). Passing `--timeframe 1D` will correctly evaluate swing setups on daily bars while allowing `agent-day` to scan intraday liquidity without resolution corruption.
9. **Strict Local Telegram API Safety**:
   - Automated signal broadcasts to Telegram channels are executed strictly via server-side database triggers (`on_signal_generated`) invoking the deployed `telegram-broadcast` Edge Function in Supabase cloud.
   - Diagnostic scripts, backtests, and manual agent runs executed locally on developer workstations must **NEVER** call `https://api.telegram.org` directly to prevent duplicate or corrupted alerts.
10. **Scenario Tree Variable Scoping in `agent-day` (`finalTp1` / `finalTp2`)**:
    - When `agent-day` constructs its Trading Central bifurcated scenario tree for `market_context`, targets must be mapped to `[finalTp1, finalTp2]`. Referencing un-aliased `[tp1, tp2]` throws a runtime `ReferenceError` during the `market_context` upsert, aborting the pipeline after trade insertion.
11. **PAMM Portfolio Drawdown Circuit Breakers (`No volume allocated`)**:
    - When an S-Tier signal generates `Execution Skipped: No volume allocated (Circuit Breaker / Max Drawdown reached for all users)`, the opportunity was successfully approved and scored by AI agents (e.g. `UKOIL` S-Tier 95%), but the PAMM risk desk halts trade execution because account equity drawdown limits were reached. Check account balances, open drawdown, and reset watermarks in `user_accounts` and `system_settings`.
12. **Counter-Trend Falling Knife Protection (Deterministic Alignment Veto)**:
    - For assets trading at macro extremes (e.g. Gold `XAUUSD` above $4,400 with Daily Hidden Bearish Divergence), agents enforce a Deterministic Alignment Veto to reject counter-trend longs. To originate S-Tier setups, agents should pivot to pullback short limit orders at key resistance or wait for confirmed structural break of swing support.
13. **Inter-Asset Sentiment Fallback in `pendingNewsSide` Pre-Filter**:
    - In `agent-swing` (lines 947-963), `pendingNewsSide` fetches direct sentiment for `symbol`. When `agent-news` detects a catalyst for benchmark pairs (e.g. `USOIL` Bearish or `XAUUSD` Bearish from surging 30Y Treasury yields), ensure `pendingNewsSide` falls back to the correlated peer (`UKOIL` $\leftarrow$ `USOIL`, `XAGUSD` $\leftarrow$ `XAUUSD`). This guarantees that correlated commodities receive the deterministic **+20 Macro Scout Fundamental Confluence** boost, upgrading 85% A-Tier setups into 95% S-Tier opportunities.
14. **Origination Risk Governor Dynamic Offset Calibration for Metals (`XAGUSD`)**:
    - For `XAGUSD` (Contract Size = 5,000 oz $\implies \$50.00$ per $\$1.00$ move), the maximum stop distance allowed under the $\$45.00$ cap ($3.0\%$ of $\$1,500$ equity) is strictly:
      $$\text{Max Stop Distance} = \frac{\$45.00}{0.01 \times \$50.00} = \$0.90$$
    - When daily/intraday ATR is elevated, raw stop placement (e.g. $\$3.09$) creates $\$154.60$ risk. The Risk Governor attempts to pull back the entry, but if the required entry offset exceeds `dynamic ATR buffer` ($0.515$), the setup is rejected with `entry offset exceeds dynamic ATR buffer`.
    - **Remediation**: The Adaptive Pullback Limit Solver must anchor the Limit Order strictly within $\$0.90$ of the confirmed swing invalidation pivot, or configure the metal buffer threshold to `Math.max(atr_14 * 1.5, currentPrice * 0.05)`.
15. **Cross-Timeframe Transition Handling (Intraday Extension $\to$ Macro Swing Exhaustion)**:
    - As demonstrated in `UKOIL`, `agent-day` captured an S-Tier 95% Bullish Continuation setup on M30 (Entry @ $\$102.49$, hitting TP2 @ $\$105.28$, status: `WON`). Simultaneously, once price expanded into the apex of the Daily Rising Wedge with RSI at 73.3, `agent-swing` originated an A-Tier 85% Short (@ $\$104.75$, TP2 @ $\$94.49$).
    - Pipeline operators must ensure intraday trend positions are fully realized / scaled out at TP2 before taking macro exhaustion swing entries to avoid margin netting conflicts.
16. **Consolidation / CHOP Passive Limit Recovery Protocol (`XAUUSD` & `BTCUSD`)**:
    - When pareto assets enter macro range consolidation (e.g. `XAUUSD` at $4,352 or `BTCUSD` at $77,270), `agent-swing` rejects with `No valid swing setup identified: Consolidation / CHOP without clear edge`.
    - Instead of discarding the asset, the pipeline should anchor a passive Limit Order at the 50.0% / 61.8% Fibonacci Golden Pocket or nearest structural Order Block / FVG (e.g. BTCUSD Buy Limit at 61.8% Fib $70,006, Gold Sell Limit at $4,397 FVG). This compresses stop distance, expands R:R to $\ge 1:2.5$, and elevates the setup into S-Tier.
17. **`agent-day` Macro Scout Fundamental Alignment Bonus (+20)**:
    - While `agent-swing` grants +20 confidence for aligning with `pendingNewsSide`, `agent-day` currently lacks an explicit +20 Macro Scout bonus in `agent-day/index.ts` (only applying +10 for S/R flips and +5 for session opens).
    - Implementing this fundamental alignment check in `agent-day` elevates high-probability intraday setups (75-80 confidence) into the 95+ S-Tier bracket when technicals align with live macro news from `market_context`.
18. **Adaptive Limit Solver Order Type Decoupling in `agent-swing`**:
    - In `agent-swing/index.ts` (line 562), the Adaptive Limit Solver is conditionally locked to `entry_type === "Market"`. If the LLM proposes a Limit order where Target 2 R:R is $< 1:1.70$, the solver is bypassed, routing the trade to `REQUIRE_LTF_DRILLDOWN` or rejection.
    - Removing the `"Market"` string restriction allows the solver to automatically recalculate any sub-optimal Limit order to guarantee the institutional $\ge 1:1.75$ R:R threshold.
19. **Live S-Tier Intraday Benchmark Case Study (`XAGUSD` M30 Short)**:
    - **Execution Proof**: Ticket `602943419`, Status `ACTIVE`, Confidence `92` (S-Tier 🏆).
    - **Parameters**: Sell Limit @ $\$65.31208$, SL @ $\$65.9771$ ($1.25\times\text{ATR}$ Volatility Guard), TP1 @ $\$64.5741$, TP2 @ $\$64.1121$, TP3 @ $\$63.1221$.
    - **Capital Efficiency**: Stop distance of $\$0.665 \times \$50.00 = \$33.25$ risk (under 3% cap), yielding $EV_{\text{TP2}} = +\$36.69$ ($+1.10R$) and $EV_{\text{TP3}} = +\$73.82$ ($+2.22R$) per 0.01 lot.
20. **Revalidation Seasoning & Unfilled Limit Order Protection**:
    - **Problem**: When `agent-day` or `agent-swing` originates a Limit Order awaiting a pullback fill (e.g. `XAGUSD` Sell Limit @ $65.31 while spot is $64.19), Phase 1 signal revalidation must NOT evaluate it prematurely or confuse resting limit distance with an active position approaching TP.
    - **Resolution**:
      * **Minimum Seasoning Guard**: Signals created $<15$ minutes ago (`hoursElapsed < 0.25`) are strictly bypassed during revalidation passes.
      * **Programmatic Limit Guard (`isUnfilledLimit`)**: If a limit order has not yet been filled (`currentPrice > entryPrice` for LONG, or `currentPrice < entryPrice` for SHORT), any AI-generated `TAKE_PROFIT` or `TIGHTEN_STOP` is intercepted and overridden to `MAINTAIN`.
      * **Timeframe Scoping**: `agent-swing` strictly revalidates daily swing signals (`1d`), preventing cross-agent interference with intraday scalps.
      * **Profit Securing Status Mapping**: Legitimate early profit securing on filled active positions updates `status: "WON"`, never `"REJECTED"`, preserving transparency in dashboard metrics.
21. **The 5 Institutional Signal Quality Guards (`agent-risk.ts`)**:
    - **2-Hour Debounce / Rate Limiter**: Bypassed for distinct timeframes (e.g., M30 scalps vs 1D swings) or opposite direction reversals, but blocks rapid duplicate signal churn on the same asset.
    - **Sibling Consensus Shield**: Blocks concurrent unhedged stacking or contradictory signals on correlated assets (e.g., index stacking between `SPX500` and `US30`).
    - **Zero-Token Geometric Hard Gate**: Validates mathematical orientation before LLM generation (SL < Entry < TP for Long, SL > Entry > TP for Short) to save latency and token costs.
    - **Price Extension Filter**: Prevents chasing trades when current spot has already extended $> 0.5\times\text{ATR}$ past the proposed entry price.
    - **Account-Aware Stop Bounds Validation**: Dynamically verifies that stop distance $\times$ contract point value $\le$ `risk_per_trade_pct` of live account equity (1% = $6.21 on $621 at 0.01 lot as of 21 Dec 2026; the 2% default applies only without live settings), protecting the account from outsized tail risk on commodities with large contract multipliers.
22. **Autonomous Pullback Limit Solver Pattern for Account Stop Bound Compliance**:
    - When raw stop distance exceeds account equity risk cap, instead of an outright rejection with `Account-Aware Stop Bound exceeded`, the engine should autonomously solve for the limit entry price:
      $$\text{Entry}_{\text{Long}} = \text{SL} + \text{MaxAllowableStopDistance}, \quad \text{Entry}_{\text{Short}} = \text{SL} - \text{MaxAllowableStopDistance}$$
      Provided this limit price lies within an achievable pullback distance ($\le 0.75\times\text{ATR}$ of current price), the signal is converted to a high-conviction discount Limit Order with asymmetric R:R ($\ge 1:3.50$ to $1:5.00$), elevating the setup to institutional S-Tier status.
23. **Pareto Asset Contract Economics & Profitability Ranking Matrix**:
    - **`UKOIL` / `USOIL` ($10.00/pt per 0.01 lot)**: Highest dollar profitability per point. An S-Tier short limit on UKOIL risking $2.04 ($20.40) to make $10.82 ($108.17) yields an extraordinary **$EV = +\$76.03$** and **1:5.30 R:R**.
    - **`ETHUSD` ($0.01/pt per 0.01 lot)**: High win rate and wide structural breathing room (Risk: $273.41 \implies \$2.73$ risk; Reward to TP2: $642.51 \implies \$6.43$ reward; $EV = +\$4.14$). Extremely safe swing, but modest dollar yield on micro lots.
    - **`US30` ($0.01/pt per 0.01 lot on micro-CFD)**: High structural conviction (Double Top + RSI divergence). Risk: 1,155.44 pts ($11.55); Reward to TP2: 2,022.02 pts ($20.22); $EV = +\$12.28$ (R:R 1:1.75).
    - **`XAGUSD` ($50.00/pt per 0.01 lot)**: Extreme dollar leverage per dollar move ($50/pt). Requires tight stops ($\le \$0.66$) to stay under capital caps.
    - **`XAUUSD` ($1.00/pt per 0.01 lot)**: Exceptional geometric clarity. An S-Tier short limit on Gold risking $41.00 ($41.00 risk) to capture TP2 $219.50 ($219.50 reward) yields an outstanding **$EV = +\$154.38** and **1:5.35 R:R**.
24. **Reasoning Model API Compatibility Protocol (`gpt-6-astra`)** (handled centrally in `packages/core/llm/openai.ts`; applies only with `AI_PROVIDER=openai`):
    - When deploying modern reasoning models (`gpt-6-astra`, `o1`, `o3-mini`) via OpenAI API `/v1/chat/completions`:
      * Always supply `max_completion_tokens: 1500+` instead of `max_tokens` (`Unsupported parameter: 'max_tokens' is not supported with this model`).
      * Internal reasoning tokens are deducted from `max_completion_tokens`. Setting it too low (< 300) causes empty completions or JSON truncation.
      * Omit `temperature` or leave at default (`Only the default (1) value is supported`).
      * Omit `top_p`, `presence_penalty`, and `frequency_penalty`.
25. **Symbol-Scoped Volatility Lockouts & Manual Overrides**:
    - `market_context` entries with `agent_persona = 'VOLATILITY_LOCKOUT'` must always be queried with `.in("symbol", targetSymbols)` rather than globally across the database.
    - An isolated macro news spike on one currency (e.g. USDCAD on Canadian CPI) must NEVER lock out un-correlated global assets (`XAUUSD`, `BTCUSD`, `UKOIL`).
    - Passing `--is_manual` / `--manual` or `{ "is_manual": true }` must bypass volatility and market-closed gates for on-demand structural audits.
26. **XAUUSD Macro-Technical Confluence Playbook**:
    - **Macro Swing Geometry**: D1 Swing Low $3,959.54 $\to$ Swing High $4,728.30 ($768.76 pt range).
    - **Key Fibonacci Structural Levels**:
      * **23.6% Retracement**: $4,546.87 (Macro Distribution Ceiling)
      * **38.2% Retracement**: $4,434.63 (Major Breakout Pivot / Tested Sep 9-10)
      * **50.0% Retracement**: $4,343.92 (Key Trend Decision Level / Bearish Order Block)
      * **61.8% Golden Pocket**: $4,253.21 (Primary Institutional Demand Floor)
      * **78.6% Deep Retracement**: $4,124.06 (Deep Value Mean Reversion Target)
      * **100.0% Swing Low**: $3,959.54 (Macro Cycle Base)
    - **News Catalyst Integration (`agent-news`)**:
      * Fed rate hike bets and surging 10Y/30Y yields generate a persistent fundamental headwind (-8/10 Bearish) on bullion.
      * S-Tier confluence is achieved by fading pullbacks into the 50% Fib / D1 Bearish Order Block ($4,343.50) with TP1 at the Golden Pocket ($4,253.20) and TP2 at the 78.6% Fib ($4,124.00).
27. **Local Structural Pivot Anchoring vs. Macro Extreme in Origination Risk Governor**:
    - On commodities with $1.00+ point values (`XAUUSD`, `UKOIL`, `USOIL`), anchoring swing invalidations to the macro cycle extreme ($4,626 - $4,728) creates a $300+ stop distance that instantly triggers the $45.00 account risk cap.
    - **Remedy**: Swings must anchor invalidation stops to the immediate local structural pivot or Fibonacci reaction level (e.g., $4,384.50 above the 50% Fib / Order Block ceiling) with a $1.0\times\text{ATR}$ buffer. This compresses stop distance to $\le \$41.00$, passing the Origination Risk Governor with 1:5.35 R:R.
28. **Live S-Tier Intraday Benchmark Case Study (`UKOIL` M30 Long — Ticket 604132887)**:
    - **Execution Proof**: Ticket `604132887`, Status `ACTIVE`, Confidence `90` (S-Tier 🏆), Source `agent-day`.
    - **Parameters**: Buy Limit @ $\$102.78876$ (anchored to confirmed Bullish S/R flip @ $\$102.278$), SL @ $\$99.9995$ ($1.0\times\text{ATR}$ buffer below S1/structural pivot), TP1 @ $\$105.28121$, TP2 @ $\$106.94284$, TP3 @ $\$110.50348$.
    - **Confluence Architecture**:
      * **Macro Scout Alignment (+15)**: Geopolitical headlines ingested by `agent-news` (Trump commentary on Middle East conflict & Iran supply risks in `market_context` with 4h TTL) verified upside pressure.
      * **Structural S/R Flip (+10)**: Prior resistance broken and holding as dynamic support at $\$102.278$.
      * **Mean Reversion / Channel Boundary**: Extreme intraday VWAP oversold conditions at horizontal channel lower boundary with volume anemic regime routing.
    - **Contract Mathematics & Expected Value (0.01 lot = 10 barrels = $10.00 / $1.00 move)**:
      * Stop Distance: $\$2.78926 \implies \$27.89$ risk (comfortably under the $33.00 capital cap).
      * Reward to TP2: $\$4.15408 \implies \$41.54$ reward (R:R $= 1:1.49$).
      * Reward to TP3: $\$7.71472 \implies \$77.15$ reward (R:R $= 1:2.77$).
      * S-Tier Win Probability ($75\%$):
        $$EV_{\text{TP2}} = (0.75 \times \$41.54) - (0.25 \times \$27.89) = \$31.16 - \$6.97 = +\$24.19\text{ per 0.01 lot}$$
        $$EV_{\text{TP3}} = (0.75 \times \$77.15) - (0.25 \times \$27.89) = \$57.86 - \$6.97 = +\$50.89\text{ per 0.01 lot}$$
29. **The Account-Aware Stop Bound Paradox on Macro Daily Swings vs. Intraday Scalps**:
    - **The Bottleneck**: `agent-risk.ts` enforces `validateAccountStopBounds` capping loss at $2.0\%$ of equity ($20.40 on $1,020 capital at 0.01 min lot).
    - For high point-value assets on daily charts:
      * **`XAUUSD` ($1.00/pt)**: Max allowable stop distance is strictly $\$20.40$. Daily ATR is $\sim \$87.55$. A standard daily swing stop (e.g. $\$111.62$) risks $\$111.62$ ($10.9\%$ of equity), triggering immediate Execution Desk rejection.
      * **`XAGUSD` ($50.00/pt)**: Max allowable stop distance is strictly $\$0.408$. Daily ATR is $\sim \$2.66$. A standard daily swing stop risks $\$133.28$ ($13.0\%$ of equity), triggering immediate rejection.
    - **Remediation & S-Tier Generation Protocols**:
      1. **Autonomous Backward Pullback Limit Solver**: When `validateAccountStopBounds` fails, instead of rejecting the setup, solve for the limit entry price backward from the structural invalidation pivot:
         $$\text{Entry}_{\text{Short}} = \text{SL} - \text{MaxAllowableStopDistance} \quad (\text{e.g. } \$4,426.97 - \$20.40 = \$4,406.57)$$
         If this limit price lies within achievable pullback reach ($\le 0.75\times\text{ATR}$), convert to a discount Limit Order. This yields asymmetric R:R ($> 1:5.0$) while guaranteeing $100\%$ account risk compliance.
      2. **Cross-Timeframe LTF Execution Routing**: When `agent-swing` originates a high-conviction macro setup (e.g. Gold 95% S-Tier), route order placement to `agent-day` (M30/H1) to anchor the stop around tight intraday microstructure (Order Blocks, FVGs, or M30 S/R flips) rather than the wide daily candle extreme.
      3. **Capital-Adaptive Scaling**: Ensure `portfolioCapital` in `validateAccountStopBounds` queries live total account balance from `user_accounts` rather than falling back to the conservative $1,020 default.
30. **Pareto Symbol Profitability & Execution Recommendation**:
    - **Best Executable S-Tier Signal**: **`UKOIL` (30m Long, Ticket 604132887, Status: ACTIVE)**. Provides immediate actionable edge, strict risk compliance ($27.89 risk), and strong positive expected value ($EV_{\text{TP3}} = +\$50.89$).
    - **Highest Asymmetric Yielding Setup**: **`XAUUSD` Macro Swing Short (Conf 95%)** and **`XAGUSD` Macro Swing Short (Conf 90%)**. Both deliver massive macro confluence (50% Fib, D1 Bearish FVG, surging US Treasury yields), but require the Autonomous Backward Pullback Limit Solver or M30 LTF drilldown to compress stops into account-compliant bounds ($20.40 max risk), unlocking $EV > +\$160.00$ per 0.01 lot.

