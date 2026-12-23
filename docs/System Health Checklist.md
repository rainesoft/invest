# RaineInvest: Daily System Health Checklist

A rapid, structured checklist to verify that all autonomous subsystems (VPS ingestion, Edge Function agents, PAMM execution, database health, risk controls) are fully operational.

> [!IMPORTANT]
> **Primary Architecture:** RaineInvest prioritizes the zero-latency **MT5 VPS Execution Architecture** as the primary source of truth for market data and trade execution. MetaAPI is strictly maintained as an autonomous failover layer. If the VPS stream fails, it must be investigated and restarted immediately to avoid long-term reliance on MetaAPI polling.

## 0. Current runbook (start here)

The rest of this checklist grew over many incidents. Some sections describe the old VPS/OpenAI/`public` setup. This section is the current procedure for the shared Supabase project (`gllwpzoiiqajxqznwago`, schema `invest`). Run every query with `SELECT` only. Any write to fix something needs the owner's go-ahead.

### 0.0 Findings log (read first, update last)

Each health check starts here and ends here. agent-sre's hourly rows show only what is wrong now; this table keeps what earlier checks found, so the next check can tell whether a fix worked or an issue came back.

At the start of a check, re-test every row that is not `resolved` or `false alarm`, and every fix shipped since the last check (compare the error count before and after, with times). At the end, update each row's status and add a row for each new finding. Statuses: `open`, `monitoring` (fix shipped, not yet proven), `resolved`, `recurred`, `false alarm`, `needs decision`.

| First seen | Issue | Evidence | Status | Fix / next step |
|---|---|---|---|---|
| 2026-12-21 | "Signal Pipeline Starved" blamed `Structural R` | Most rejections were `REJECTED_BY_SIGNAL_DISCIPLINE`, which the probe did not count | resolved | PR 145: probe counts every `REJECTED_BY_*`; deliberate stand-asides are notices |
| 2026-12-21 | Crypto US-open blackout looked like a DST bug | Requests queued at 14:0x ran at 14:24 after worker restarts | false alarm | Check `net._http_response.created` for the real run time before blaming a gate |
| 2026-12-21 | Live trades blocked by drawdown guard | HWM 5000 against capital 621.26 | resolved | HWM and daily starting equity reset to 621.26 with approval. Check the baseline every time (0.7) |
| 2026-12-21 | Stale PENDING_APPROVAL BTC rows held the pyramiding and exposure limits | Rows 0859b072…, 0e23dca0… | resolved | Rejected with approval. agent-sre expires PENDING rows after 24h |
| 2026-12-21 | MetaAPI candle fetches fail now and then on every symbol, and the errors were swallowed | 22 Dec 00–14 UTC: about 25 failures (429 TooManyRequests, 500 marketData, timeouts), mostly 06:00–07:31 when the swing London jobs (07:05/07:08/07:11) overlap agent-day and the fx-majors jobs. The cache fallback covered them | monitoring | PR 150 logging works. London swing jobs moved to 07:17/07:22/07:27 on 22 Dec; check whether the 06:00–07:31 failures drop. Still to try: no retry of a 429 after 1s 23 Dec 00:40 check: 24 failures on 22 Dec, the last at 13:01, none after the PR 164 bar cache (deployed 17:21). The test is 23 Dec 06:00-07:31, the first morning with both changes. 23 Dec 10:00 check: the first morning with both changes had 4 timeouts (06:06-08:06, agent-day), no 429s, against 24 failures on 22 Dec. Keep watching for a second clean morning. 23 Dec 11:50 check: 2 more timeouts outside the morning (11:31, XAUUSD and BTCUSD 30m, agent-day), no 429s since 22 Dec 13:01. |
| 2026-12-21 | Pre-news VOLATILITY_LOCKOUT never blocks anything | agent-news writes symbol `GLOBAL`; agent-day and agent-swing query `.in("symbol", symbols)` | needs decision | Matching `GLOBAL` would pause every symbol for up to 105 min. Owner to decide |
| 2026-12-21 | agent-news filed a bitcoin headline under UKOIL BULLISH | `market_context` row 21 Dec 17:55 | open | Check the symbol mapping in agent-news |
| 2026-12-21 | agent-post-mortem has never run | No `invest-agent-post-mortem` cron job | monitoring | Scheduled 22 Dec: `invest-agent-post-mortem`, Saturday 08:23 UTC. First run 26 Dec: check for `WEEKLY_POST_MORTEM_GENERATED` with `croReportSent: true` |
| 2026-12-22 | `invest-agent-trade` (position management) is unscheduled while live trading is on | `cron.job` | false alarm | `invest-position-manager` (every 5 min) calls agent-trade and manages positions |
| 2026-12-22 | Master account below both drawdown limits: −6.1% today and from the HWM (limits 5% and 5%) | `BROKER_BALANCE_AUTO_SYNC` 11:45, delta −38.11 (621.19 → 583.08), no `user_trades` rows in 4 days, so it came from manual trades (XAUUSD 646769709, UKOIL 645108787) or a withdrawal. Owner confirmed: a manual trading loss | resolved | The guard worked as designed. At 22:27 UTC the owner approved resetting the HWM and daily starting equity to 583.08 (`DRAWDOWN_BASELINE_RESET` in audit_log), because recovery-mode sizing left no S/A trade able to fit the 0.01-lot minimum. Earlier note: the HWM was kept at 621.26. Daily breaker blocks agent trades until the 22:00 reset; after that recovery mode allows only S/A at 35–50% size (about $2 risk, too small for most 0.01-lot stops), and a hard stop at 7.5% (capital under 574.67). Agents resume full size when capital is back above 590.20 (5% below the HWM) |
| 2026-12-22 | exness-history-sync cannot tell a withdrawal from a trading loss | It labels every fall "Withdrawal / Realized Loss Reconciled" and keeps the HWM | monitoring | Read MetaAPI balance deals; on a withdrawal scale the HWM and daily starting equity down, as `invest_06_customer_capital_from_wallet` does for wallets Same PR: balance-operation deals (DEAL_TYPE_BALANCE and others) now shift the baselines and are audited as `balance_ops`, so a withdrawal is no longer drawdown. Next: confirm on the first deposit or withdrawal. Deployed 23 Dec 10:12 (PR 179); no deposit or withdrawal yet. |
| 2026-12-22 | Manual trades on the master account count against the agents' drawdown limits | Same account, same `user_risk_settings` row | monitoring | Separate account for manual trading, or accept that manual losses pause the agents 23 Dec 02:00: BROKER_BALANCE_AUTO_SYNC moved capital, the high-water mark and the day's start from 583.08 to 654.34 (+71.26, "Deposit / Realized Profit"), and a new manual XAUUSD BUY 0.01 (position 647465465) is open. The agents' 5% limits now trip if manual trades lose about $33. Owner chose to exclude them (23 Dec). PR fix/drawdown-baseline-excludes-manual-trades: exness-history-sync moves the baselines by manual-trade and deposit/withdrawal deals (packages/risk/drawdown-baseline.ts), agent-trade sizes on equity without manual floating P&L. Next: the first BROKER_BALANCE_AUTO_SYNC after a manual close shows `manual_pnl` and `baseline_shift`, and the baselines move with it. PR 179 deployed 23 Dec 10:12. 11:50: the balance has not changed since 02:00 (654.34), so the ledger has not run yet and `drawdown_ledger_cursor` is still unset (expected). |
| 2026-12-22 | Tavily search out of credit | `[News] Tavily fallback to RSS. Status: 432`: 178 warnings in agent-day, analyst-mcp, agent-swing | open | Top up or upgrade the Tavily plan (owner), or accept RSS-only headlines. Add an agent-sre notice for a 432 23 Dec: still 432, 332 warnings in the 24 h to 00:40 (agent-day 257, analyst-mcp 61, agent-swing 14). 23 Dec 10:00: 145 warnings since 00:40 (agent-day 114, analyst-mcp 18, agent-swing 13). The forex news runs rate all 7 majors NEUTRAL, plausibly from thin RSS-only evidence. 23 Dec 11:50: 64 warnings since 10:00 (agent-day 52, analyst-mcp 12). |
| 2026-12-22 | agent-sre raises "HTTP / Webhook Errors: 503" for agent-trade | All five agent-trade 503s (00:00, 03:20, 04:25, 08:00, 13:40) match `REVERSE_SYNC_SKIPPED`: agent-trade returns 503 on purpose when a MetaAPI read fails | false alarm | Make agent-sre skip agent-trade 503s that match a `REVERSE_SYNC_SKIPPED` row, or have agent-trade return 200 with `skipped: true` Done in PR 160: agent-trade still returned 7 such 503s on 22 Dec (last 21:40) and no heartbeat since raised a 503 issue. |
| 2026-12-22 | analyst-mcp fetches the ForexFactory calendar on every tool call and gets 429 | 42 warnings; the managed analysts see "API Error" for the calendar | resolved | Read `system_settings.macro_oracle_context` first, as agent-day does PR 160 reads the cache first: 46 failures on 22 Dec, the last at 14:10, none since through 11 analyst sessions (23 Dec 00:40 check). |
| 2026-12-22 | Agents fell back to a $5,000 account at 2% in three places (pre-AI stop check, master settings read, aggregate heat check) | `REJECTED_BY_RISK_PRE_AI` "$100.00 on $5000 capital" on XAUUSD/XAGUSD/UKOIL at 19:55 and 22:26 | resolved | PRs 169, 170 and 171 deployed 22-23 Dec (last 00:32 UTC). 23 Dec 00:40: no "$5000" messages since 23:20, no `RISK_SETTINGS_UNAVAILABLE` rows, agent-day 00:01 run 200. Next: agent-swing's 07:17 run is fine and no "Risk Check Failed" appears 23 Dec 10:00: agent-swing's 07:17-07:27 runs quoted live capital; no "$5000", "Risk Check Failed" or RISK_SETTINGS_UNAVAILABLE since the deploys. |
| 2026-12-22 | No news input for forex | raine-news covered only the 7 non-forex default symbols; no live forex `MACRO_SCOUT` row | resolved | PR 167: `raine-news-fx-hourly` is active (weekdays :37), first run 23 Dec 06:37. Next: 7 forex `NEWS_ANALYST_SHADOW` rows an hour, and the run's cost 23 Dec 10:00: 4 runs (06:45, 07:44, 08:37, 09:40, a few minutes after :37), each storing all 7 majors in market_context (run_label hourly-fx). Run cost not checked. |
| 2026-12-23 | Shadow rows counted as live signals in the risk checks | Debounce, concentration, sibling consensus, exposure and heat, agent-day's daily swing directive and agent-sre's pending-approval clean-up read `PENDING_APPROVAL` rows without excluding `edge_shadow`; no shadow rows existed yet | monitoring | PR 176 (deployed 23 Dec 09:40): a shadow row blocks only its own source and counts nowhere else. Next: when the first shadow row exists, confirm other agents still pass debounce and concentration on that symbol 11:50: still 0 shadow rows; the first 4h run is at 12:25. |
| 2026-12-23 | 4h breakout shadow test started | Only candidate from the 23 Dec research runs (docs/Backtesting.md) | monitoring | PR 177 deployed; `invest-rule-signals-4h` scheduled at 25 past every 4th hour, first run 12:25 UTC. Next: each run returns a result for all 4 symbols, rows are `edge_shadow` true, 4h bars are cached for scoring |
| 2026-12-23 | Position manager logged the owner's manual positions as "orphaned broker trade ... Recovering" every 5 minutes | resolved | Misleading only: the recovery touches a `user_trades` row with that ID, and manual trades have none. PR 180 (deployed 23 Dec 10:32) logs "was not placed by the platform (manual trade); left alone". Seen at 10:35 for 647465465. |
| 2026-12-23 | After a live candle timeout, agent-day analyses a cached 30m bar that was saved while still forming | open | 11:31: live fetch for XAUUSD and BTCUSD 30m timed out; `fetchBars` (packages/execution/index.ts:405-412) fell back to the raw cache, whose newest row was the 11:00 bar written early in its life (XAUUSD v 806, BTCUSD v 541, against 3,307 and 2,399 for the 10:30 bar) and never refreshed. Both logged `volume is ANEMIC (Ratio: 0.15x)`. No signal resulted. Proposed fix: on fallback, serve the cache only when its newest row is the bar forming now (as `closedBarsFromCache` does), else skip the symbol for that run. Changes trading slightly (a symbol is skipped after a timeout). Next: count `trying the cache` lines followed by ANEMIC 0.1x-0.2x. |

### 0.1 agent-sre's own verdict

`agent-sre` runs hourly (`invest-agent-sre`, minute 15) and writes `SRE_HEARTBEAT` (healthy) or `SRE_HEALTH_ALERT` (with `issues`) to `invest.audit_log`. Read the last 12 rows first:

```sql
select action, created_at, payload_json->'issues' issues, payload_json->'notices' notices
from invest.audit_log where action in ('SRE_HEARTBEAT','SRE_HEALTH_ALERT','SRE_AUTO_REMEDIATION')
order by created_at desc limit 12;
```

Before fixing anything, check that each alert is a real fault and not a probe that is wrong. On 21 Dec "Signal Pipeline Starved" blamed `Structural R`, but most of the rejections were the signal-discipline trend rule. The probe did not count `REJECTED_BY_SIGNAL_DISCIPLINE`; now it counts every `REJECTED_BY_*`, and when the top reason is a deliberate stand-aside it reports a notice instead of an alert.

### 0.2 Cron jobs (all `invest-*`)

```sql
select j.jobid, j.jobname, j.schedule, j.active,
  count(d.*) filter (where d.start_time > now()-interval '12 hours') runs_12h,
  count(d.*) filter (where d.status='failed' and d.start_time > now()-interval '12 hours') failed_12h,
  max(d.start_time) last_run, (array_agg(d.status order by d.start_time desc))[1] last_status
from cron.job j left join cron.job_run_details d on d.jobid=j.jobid
where j.jobname like 'invest-%' group by 1,2,3,4 order by 2;
```

Expect `failed_12h = 0`. `invest-agent-trade` is unscheduled (see the findings log). Weekday-only jobs show no runs at weekends. When a run looks late, use `net._http_response.created` for the real time: worker restarts can delay a queued request by many minutes.

### 0.3 HTTP responses and function logs

- `net._http_response` keeps about 6 hours. Look for `status_code >= 300`, `timed_out`, or bodies containing `"error"`, `TypeError` or `ReferenceError`.
- Edge logs (Supabase MCP `query_logs`, `source = 'function_edge_logs'`): group by `log_attributes['request.pathname']` and `log_attributes['response.status_code']`.
- Function logs (`source = 'function_logs'`, `level in ('error','warning')`): group by message.
- **Known noise, not faults:**
  - 404s on `/functions/v1/ai` and `/functions/v1/chat`: outside scanners.
  - One 400 then a 202 on `analyst-mcp` or `news-mcp` at the start of a managed-agent session: MCP handshake.
  - Single 401s right after a manual test.
  - `[Bars] Live MetaApi fetch returned nothing ...; trying the cache`: transient. The cache is used only when its newest bar is fresh.
  - One-off MetaAPI `429` or `Signal timed out`: the position manager and history sync skip that cycle by design (`REVERSE_SYNC_SKIPPED`).
  - agent-trade `503` at the same minute as a `REVERSE_SYNC_SKIPPED` row: a deliberate response to a failed MetaAPI read.
  - A single `520` from Cloudflare on any function.
  - A single agent-sre `Telegram Bot Unreachable: getWebhookInfo failed` that clears at the next heartbeat (23 Dec 01:15). Escalate when it repeats.
  - A single `[Bars] MetaApi candles failed for <symbol> <tf>` (PR 150). Group the reasons by symbol and timeframe; escalate when one symbol fails on most runs or the reason is `404` (a wrong symbol alias).
- **Escalate:** a 5xx that repeats, any `AGENT_CRASH`, `AI_API_ERROR` or `AI_QUOTA_EXHAUSTED`, or the same MetaAPI warning on most symbols for several hours.

### 0.4 Audit log by action (last 14 hours)

```sql
select action, count(*) n, max(created_at) last,
  left((array_agg(payload_json::text order by created_at desc))[1],300) sample
from invest.audit_log where created_at > now()-interval '14 hours'
  and action not in ('SRE_HEARTBEAT','RESEARCH_RUN')
group by action order by n desc limit 40;
```

`REJECTED_BY_*` rows are the agents' filters at work. Check that their mix makes sense: one reason at 100% for hours means a broken filter, except for the stand-aside rules in 0.1. `BROKER_RECONCILIATION_MISMATCH` lists broker positions with no `user_trades` row. The owner's manual trades show up here (UKOIL position 645108787, confirmed manual on 20 Dec).

### 0.5 Data freshness and pipeline state

```sql
select 'pti '||timeframe k, count(distinct symbol)::text n, max(ts)::text last from invest.market_data_pti group by timeframe
union all select 'treasury_3h', count(*)::text, max(snapshot_timestamp)::text from invest.treasury_snapshots where snapshot_timestamp > now()-interval '3 hours'
union all select 'macro_scout_24h', count(*)::text, max(created_at)::text from invest.market_context where agent_persona='MACRO_SCOUT' and created_at > now()-interval '24 hours'
union all select 'news_shadow_3h', count(*)::text, max(created_at)::text from invest.market_context where agent_persona='NEWS_ANALYST_SHADOW' and created_at > now()-interval '3 hours'
union all select 'analyst_last', count(*)::text, max(created_at)::text from invest.analyst_proposals
union all select 'opps_open', count(*)::text, max(created_at)::text from invest.trade_opportunities where status in ('APPROVED','PENDING_APPROVAL','ACTIVE')
union all select 'opps_unscored', count(*)::text, min(created_at)::text from invest.trade_opportunities where scored_at is null and status not in ('APPROVED','PENDING_APPROVAL','ACTIVE','REJECTED') and created_at > now()-interval '30 days'
union all select 'user_trades_open', count(*)::text, max(created_at)::text from invest.user_trades where status in ('OPEN','PENDING','VPS_PENDING','VPS_PROCESSING');
```

- `pti 30m` should be under 1 hour old while its markets are open.
- Treasury writes every hour.
- `MACRO_SCOUT` writes only on a high-confidence catalyst, so quiet days and weekends often have none. That alone is not a fault: check that `agent-news` returns 200 with `ai_errors: []`.
- `NEWS_ANALYST_SHADOW` should land every weekday hour from 06:07 to 20:07 UTC (raine-news). agent-sre alerts after 3 hours of silence between 09 and 21 UTC.
- `opps_unscored` should be 0, because resolve-outcomes scores every 10 minutes.

### 0.6 Managed agents (Claude platform)

Run the **managed-agents** workflow with `status` checked. It is read-only. Every deployment should be `active` with recent runs, no `session.error` and no `FAILED` run. The deployments are raine-analyst-intraday, raine-analyst-swing and raine-news-hourly. The status output does not show cost; check session cost in the Console.

### 0.7 Live execution safety

Live trading is on for the owner's master account (MetaAPI). `EXECUTE_TIERS` decides which tiers place orders; manual runs (`is_manual`) never execute.

- `auto_trading_enabled` is `true`. If it is `false`, say so: nothing will trade.
- `EXECUTE_TIERS` and `SIGNAL_PUBLISH_MODE` are GitHub Variables synced to function secrets. Read them in the last `deploy-functions` run log, not with SQL.
- The drawdown baseline must match live capital. A stale high-water mark (5000 against 621 on 21 Dec) blocks every trade.
- No PENDING_APPROVAL row older than a few hours holding the pyramiding, conflict or exposure limits.
- Open `user_trades` match the broker (`BROKER_RECONCILIATION_MISMATCH`, leaving out the owner's manual trades).
- No `KILL_SWITCH_TRIGGERED` without a reason.

```sql
select key, value from invest.system_settings where key = 'auto_trading_enabled';
select user_id, portfolio_capital, high_water_mark_equity, daily_starting_equity, risk_per_trade_pct
from invest.user_risk_settings where portfolio_capital > 0;
select id, symbol, side, tier, created_at from invest.trade_opportunities
where status = 'PENDING_APPROVAL' and created_at < now() - interval '3 hours' order by created_at;
select created_at, payload_json from invest.audit_log where action = 'KILL_SWITCH_TRIGGERED' order by created_at desc limit 3;
```

`portfolio_capital` comes from the MetaAPI account balance (exness-history-sync). A high-water mark far above capital means the drawdown guard will block trades; `daily_starting_equity` should move to the day's opening equity. Explain any large move in capital from closed trades.

### 0.8 Report and record

1. A table of each area with ✅, ⚠️ or ❌ and the evidence (counts and times).
2. What was fixed, what came back, and what is still open since the last check (from 0.0).
3. Each real fault: its cause (file and line), its impact, the smallest fix, its risk, whether it changes trading, and how the next check will tell that it worked. Rank by impact.
4. What needs the owner's approval. Ask before changing the database, merging, deploying, changing a cron job or turning on anything that trades.
5. Open questions to test at the next check.

Then record what you learned, in one PR (do not merge it):
- update the findings log (0.0);
- correct any stale step in this section or in the skill;
- for a new fault type, add a rule and a test in `packages/core/health-checks.ts`, so agent-sre catches it every hour;
- add each newly found false alarm to the known noise in 0.3.

## 1. Edge Infrastructure & Core DB Health
Verify that the underlying Supabase infrastructure is responsive and background scheduling is active.

- [ ] **Database Connectivity:** Verify the Supabase dashboard is accessible and the database is accepting queries.
- [ ] **Cron Scheduler Activity:** Navigate to `pg_cron` (or the internal cron dashboard) and ensure `agent-news`, `agent-swing`, and `agent-day` are firing on their expected schedules without `failed` statuses.
- [ ] **Edge Function Error Rates:** Review the Supabase Edge Functions dashboard. Verify there are no massive spikes in `5xx` errors for:
  - `agent-day`
  - `agent-trade`
  - `agent-sre`
  - `telegram-broadcast`
  - `vps-poll`
  - `vps-market-feed` (Look specifically for `HTTP 500 DB Bulk Insert Error: duplicate key value` which indicates a live-candle UPSERT failure from the EA).

---

## ⚠️ 1B. pg_cron Diagnostic — Critical Failure Check

> [!CAUTION]
> **Incident (2026-07-30):** `agent-scalper-poll`, `agent-news-poll`, and `agent-trade-manage-positions` silently failed for 1.5+ hours due to a PL/pgSQL syntax error in the cron job SQL commands. Because pg_cron fires asynchronously, **no alerts were raised** — signals simply stopped being generated. Run this check at the start of every trading day.

### Step 1 — Query the last run status for every cron job

Run the following SQL in the Supabase SQL editor or via the MCP tool:

```sql
SELECT
  j.jobname,
  j.schedule,
  j.active,
  r.status,
  r.return_message,
  r.start_time
FROM cron.job j
JOIN cron.job_run_details r ON j.jobid = r.jobid
ORDER BY r.start_time DESC
LIMIT 30;
```

- [ ] All jobs show `status = 'succeeded'`
- [ ] No job shows `status = 'failed'`

### Step 2 — If any job shows `failed`, check for this known error pattern

A `return_message` containing any of the following indicates a **PL/pgSQL anonymous block was incorrectly used** in the cron command:

```
ERROR: syntax error at or near "text"
ERROR: syntax error at or near "bigint"
ERROR: syntax error at or near "declare"
```

**Root Cause:** pg_cron does **not** support anonymous PL/pgSQL blocks (`DECLARE...BEGIN...END`). It only accepts plain SQL statements. A cron command structured like this will always fail:

```sql
-- ❌ BROKEN — do not use DECLARE blocks in pg_cron
declare
    url text;
    req_id bigint;
begin
    select net.http_post(...) into req_id;
end;
```

### Step 3 — Apply the fix

Rewrite the failing job using a plain `SELECT` statement:

```sql
-- ✅ CORRECT pattern for pg_cron
SELECT cron.alter_job(
  job_id := (SELECT jobid FROM cron.job WHERE jobname = 'agent-scalper-poll'),
  command := $$
    SELECT net.http_post(
      url := current_setting('app.supabase_url', true) || '/functions/v1/agent-scalper',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || current_setting('app.supabase_anon_key', true),
        'Content-Type', 'application/json'
      ),
      body := '{"symbols":["XAUUSD","XAGUSD","BTCUSD","UKOIL","EURUSD","GBPUSD","USDJPY","US30","NAS100"],"timeframe":"30m"}'::jsonb
    );
  $$
);
```

Repeat `cron.alter_job()` for each failing job, substituting the correct URL path and body. Verify the next scheduled run shows `status = 'succeeded'`.

### Step 4 — Confirm signals resumed

After fixing the cron jobs, run this query to confirm the agents are evaluating markets again:

```sql
SELECT action, payload_json->>'symbol' AS symbol, created_at
FROM audit_log
WHERE action = 'RESEARCH_RUN'
ORDER BY created_at DESC
LIMIT 10;
```

The `created_at` timestamps should fall within the last 4 hours for `agent-swing`, within the last 30 minutes for `agent-day`, and within the last hour for `agent-news`.

### Expected Cron Schedule Reference (15 Canonical Jobs)

| Job Name | Schedule | Expected Behaviour |
|---|---|---|
| `agent-day-poll` | `*/30 * * * *` | Fires every 30 minutes to evaluate intraday pivot setups |
| `agent-news-poll` | `0 * * * *` | Fires at the top of every hour, 7 days a week |
| `agent-swing-forex` | `0 */4 * * 1-5` | Fires every 4 hours on weekdays for Forex pairs |
| `agent-swing-crypto` | `2 */3 * * *` | Fires every 3 hours daily for BTCUSD & ETHUSD |
| `agent-swing-indices` | `6 */4 * * 1-5` | Fires every 4 hours on weekdays for Global Indices |
| `agent-swing-commodities` | `4 */4 * * 1-5` | Fires every 4 hours on weekdays for Commodities (XAUUSD, XAGUSD, UKOIL, USOIL) |
| `agent-swing-stocks-daily` | `30 13 * * 1-5` | Fires weekdays at 13:30 UTC for US Equities Market Open |
| `agent-swing-stocks` | `0 22 * * 0` | Fires Sunday 22:00 UTC for Weekly Equities Sweep |
| `agent-trade-poll` | `3-59/5 * * * *` | Fires every 5 min (offset 3m), 7 days a week |
| `position-manager-poll` | `*/30 * * * *` | Fires every 30 min, 7 days a week to trail stops, manage invalidations, and cancel stale pending orders |
| `exness-history-sync-poll` | `*/15 * * * *` | Fires every 15 min to reconcile closed trades and update portfolio capital |
| `resolve-outcomes-poll` | `*/10 * * * *` | Fires every 10 min to reconcile MT5 deals and grade trade opportunities |
| `agent-sre-poll` | `15 * * * *` | Fires hourly to run 9-point telemetry audit, execute auto-healing reconciliations, and dispatch alerts |
| `invoke_reset_daily_drawdown` | `0 22 * * *` | Fires at 22:00 UTC daily |
| `weekend-defense-cron` | `30 20 * * 5` | Fires Friday 20:30 UTC to trigger `agent-trade` roll-over sweep (closes losers, moves winners to BE) |


---

## ⚠️ 1C. pg_cron Diagnostic — Authentication Failure Check (401 Unauthorized)

> [!CAUTION]
> **Incident (2026-08-04 & 2026-08-10):** `agent-swing-poll` silently failed to execute because `current_setting('app.settings.service_role_key', true)` resolves to `null` inside the background `pg_cron` worker. Additionally, if the `CRON_SECRET` environment variable is missing from the Edge Function deployment, the function will reject the cron job's `x-cron-secret` header with a silent `401 Unauthorized`. Edge functions strictly enforce the **Security First Principle** and reject invalid tokens.

### Step 1 — Check for 401 Errors in Edge Function Logs

If cron jobs are showing `status = 'succeeded'` in `cron.job_run_details` but the agents are not producing any `trade_opportunities` or `audit_log` entries, the cron is successfully firing the HTTP request but the Edge Function is rejecting it.

1. Open the Supabase Dashboard -> Edge Functions -> Logs.
2. Filter for the failing function (e.g., `agent-swing`).
3. Look for HTTP 401 statuses.

### Step 1b — Verify Edge Function Secrets

Run the following command via the Supabase CLI to ensure that the Edge Functions have the `CRON_SECRET` loaded in their environment:
```bash
npx supabase secrets list
```
If `CRON_SECRET` is missing, set it immediately (using the `new_cron_secret` value from the database vault):
```bash
npx supabase secrets set CRON_SECRET=YourSecureCronSecretHere
```

### Step 2 — Verify the Cron Job Authorization Header

Run the following query to inspect the payload being sent by the cron jobs:

```sql
SELECT jobname, command
FROM cron.job
WHERE command LIKE '%net.http_post%';
```

Check how the authentication is being passed.

- ❌ **BROKEN:** Hardcoded token string or relying on `current_setting(...)` for the Authorization header.
```sql
headers := jsonb_build_object('Authorization', 'Bearer ' || current_setting('app.settings.service_role_key', true))
```

- ✅ **CORRECT:** Securely injected `x-cron-secret` fetched from the internal vault using `new_cron_secret` (which contains no libcurl-breaking newlines).
```sql
headers := jsonb_build_object(
  'Content-Type', 'application/json',
  'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'new_cron_secret' LIMIT 1)
)
```

### Step 3 — Apply the Fix

If any job is using an outdated or insecure key resolution method, update it immediately using `cron.alter_job()`:

```sql
SELECT cron.alter_job(
  job_id := (SELECT jobid FROM cron.job WHERE jobname = 'agent-swing-poll'),
  command := $$
    SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'new_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
  $$
);
```

### Step 4 — Check Database Triggers for Agent Handoffs

Edge Functions also receive webhook handoffs directly from database triggers (e.g., `trigger_trade_executor` calling `agent-trade`). Ensure these triggers dynamically fetch the `webhook_secret` from the vault, avoiding hardcoded legacy keys (a legacy key was once hardcoded here; it has been removed).

- ✅ **CORRECT:**
```sql
SELECT decrypted_secret INTO secret_val FROM vault.decrypted_secrets WHERE name = 'webhook_secret' LIMIT 1;
... headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret_val)
```

---

## ⚠️ 1D. pg_cron Diagnostic — Null URL Constraint Error (net.http_request_queue)

> [!WARNING]
> **Incident (2026-07-31):** The `agent-trade-manage-positions` job repeatedly failed with a `violates not-null constraint` error on the `url` column in `net.http_request_queue`.

### Step 1 — Check for NULL URL errors

If `cron.job_run_details` shows `status = 'failed'` and the `return_message` contains:

```
ERROR:  null value in column "url" of relation "http_request_queue" violates not-null constraint
```

This indicates the cron job is trying to dynamically construct the URL using `current_setting('app.supabase_url', true)`, which is resolving to `NULL` in the Postgres configuration. 

### Step 2 — Apply the Fix

Do not rely on `app.supabase_url`. Rewrite the cron job to use the hardcoded base Supabase Edge Function URL instead:

```sql
-- ❌ BROKEN:
url := current_setting('app.supabase_url', true) || '/functions/v1/agent-trade'

-- ✅ CORRECT:
url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-trade'
```

Use `cron.alter_job()` to update the command.

---

## ⚠️ 1E. pg_cron Diagnostic — Execution Timeout (Silent Aborts)

> [!CAUTION]
> **Incident (2026-08-04 / 2026-08-06):** Edge Functions like `agent-swing-poll`, `agent-trade-manage-positions`, and `agent-news-poll` silently aborted after exactly 5 seconds. `pg_net` defaults to a 5000ms timeout for HTTP POSTs. Because these functions take longer than 5 seconds to run (e.g., managing positions via MetaAPI or scraping news), the client closed the connection and Deno silently killed the execution without throwing an error log. This caused a week-long agent flatline and failed to trail live Stop Losses.

### Step 1 — Check for Missing Timeouts

Verify that all long-running cron jobs explicitly declare a `timeout_milliseconds` parameter in their `pg_net` payload.

> [!TIP]
> This check, along with the `x-cron-secret` authorization check, is now automatically swept by the `scripts/healthcheck.sql` diagnostic. It will proactively flag any misconfigured `cron.job` entries before they fail.

```sql
SELECT jobname, command
FROM cron.job
WHERE command LIKE '%net.http_post%';
```

- ❌ **BROKEN:** No timeout parameter, meaning it defaults to 5 seconds.
- ✅ **CORRECT:** `timeout_milliseconds := 150000` is explicitly set (matching the Edge Function maximum limit of 150 seconds).

### Step 2 — Apply the Fix

Alter the job to inject the timeout parameter:

```sql
SELECT cron.alter_job(
  job_id := (SELECT jobid FROM cron.job WHERE jobname = 'agent-swing-poll'),
  command := $$
    SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || current_setting('app.settings.service_role_key', true),
        'Content-Type', 'application/json'
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
  $$
);
```

---

## ⚠️ 1F. pg_cron Diagnostic — Silent Agent Crashes (AGENT_CRASH)

> [!CAUTION]
> **Incident (2026-08-23):** `agent-day` stalled and stopped evaluating trades because it silently crashed during the pipeline execution. Because it returned an HTTP 200 containing `{"error": "..."}`, `pg_cron` recorded the run as `succeeded`, hiding the crash from standard cron monitoring.

### Step 1 — Check Audit Logs for AGENT_CRASH
The agents have been patched to emit an `AGENT_CRASH` event to the `audit_log` whenever an unhandled exception causes the pipeline to fail. 
Run the following query:

```sql
SELECT payload_json->>'agent' AS agent, payload_json->>'error' AS error_message, created_at
FROM audit_log
WHERE action = 'AGENT_CRASH'
ORDER BY created_at DESC
LIMIT 10;
```

- ❌ **FAILED:** If rows are returned, the Edge Function is failing internally. Review the stack trace and the Edge Function logs to resolve the code-level exception.

---

## ⚠️ 1G. Database Webhook Trigger Diagnostic — Broken URLs & Kong Fallbacks

> [!CAUTION]
> **Incident (2026-08-24):** Database triggers (e.g. `on_signal_rejected_eject` and `trigger_email_onboarding`) repeatedly threw `"Couldn't resolve host name"` errors in `net._http_response`. These triggers relied on `current_setting('app.settings.edge_functions_base_url', true)`, which is not set in cloud Supabase, causing them to fall back to `http://kong:8000/functions/v1` (a local Docker-only domain).

### Step 1 — Check for Webhook & Cron HTTP Errors
Run this query to inspect failed `pg_net` requests and Edge Function responses:

```sql
SELECT id, status_code, error_msg, created, content
FROM net._http_response
WHERE error_msg IS NOT NULL OR status_code >= 400
ORDER BY created DESC
LIMIT 10;
```

- ❌ **DNS/URL Errors:** If rows show `error_msg = 'Couldn't resolve host name'`, inspect `pg_proc` for functions with hardcoded `http://kong:8000` or unset GUC settings. Ensure all triggers call production Edge Function URLs (`https://<project-ref>.supabase.co/functions/v1/...`).
- ❌ **HTTP 500 Responses (e.g. `Failed to fetch Master history`):** If rows show `status_code = 500` with `content = 'Failed to fetch Master history'`, `exness-history-sync` experienced a transient MetaAPI timeout or rate limit while pulling `/history-deals`. Re-invoke the function manually or verify MetaAPI token status.

---

## ⚠️ 1H. pg_cron Diagnostic — Duplicate or Conflicting Cron Jobs

> [!WARNING]
> **Incident (2026-08-26):** Redundant duplicate cron jobs (`agent-trade-manage-positions` and `position-manager-poll`) were both configured at `*/30 * * * *` invoking `agent-trade` with `{"action":"MANAGE_POSITIONS"}` concurrently, doubling server load and causing race conditions on position evaluation.

### Step 1 — Check for Duplicate Commands in pg_cron

Run the following query to detect duplicate commands or identical schedules:

```sql
SELECT command, schedule, count(*), array_agg(jobname) as duplicate_jobs
FROM cron.job
GROUP BY command, schedule
HAVING count(*) > 1;
```

- [ ] Query returns zero rows (no duplicates).

### Step 2 — Apply the Fix (Unschedule Redundant Job)

If duplicates are detected, unschedule the redundant entry and retain the canonical job:

```sql
SELECT cron.unschedule('agent-trade-manage-positions');
```

---

## ⚠️ 1I. SQL Diagnostics — Nested Aggregate Syntax Error (PostgreSQL 42803)

> [!WARNING]
> **Incident (2026-08-27):** Running the unified health audit script `scripts/full_health_audit.sql` threw `ERROR: 42803: aggregate function calls cannot be nested` because `array_agg(jobname)` was nested inside `jsonb_agg(...)` within the same `GROUP BY` SELECT clause.

### Step 1 — Verify Diagnostic Query Pattern

When aggregating grouped rows into a JSON array in Postgres, always use a derived subquery rather than nesting aggregates:

- ❌ **BROKEN (PostgreSQL Error 42803):**
```sql
SELECT COALESCE(jsonb_agg(jsonb_build_object(
  'duplicate_jobs', array_agg(jobname),
  'schedule', schedule,
  'count', count(*)
)), '[]'::jsonb)
FROM cron.job
GROUP BY command, schedule
HAVING count(*) > 1;
```

- ✅ **CORRECT (Derived Subquery Table):**
```sql
SELECT COALESCE(jsonb_agg(jsonb_build_object(
  'duplicate_jobs', sub.duplicate_jobs,
  'schedule', sub.schedule,
  'count', sub.cnt
)), '[]'::jsonb)
FROM (
  SELECT array_agg(jobname) AS duplicate_jobs, schedule, count(*) AS cnt
  FROM cron.job
  GROUP BY command, schedule
  HAVING count(*) > 1
) sub;
```

---

## ⚠️ 1J. PostgREST Foreign Key Relationship Constraint Diagnostic (HTTP 400 Bad Request)

> [!WARNING]
> **Incident (2026-09-01):** `agent-trade` queries attempting embedded table joins (e.g., `.from("user_trades").select("..., user_risk_settings!inner(...)")`) failed with PostgREST `HTTP 400 Bad Request` ("Could not find a relationship between 'user_trades' and 'user_risk_settings' in the schema cache"). Because `user_trades` and `user_risk_settings` both reference `auth.users(id)` without a direct foreign key constraint between them, PostgREST cannot perform embedded joins.

### Standard Rule:
In Edge Functions, never use PostgREST embedded table joins (`parent(child(...))`) unless an explicit PostgreSQL `FOREIGN KEY` constraint exists between those two tables. If no direct foreign key exists, perform two sequential queries:
1. Query the primary table (`user_trades`).
2. Extract user IDs and query the secondary table (`user_risk_settings`) using `.in("user_id", userIds)`.
3. Map records in-memory via a JavaScript `Map`.

---

## ⚠️ 1K. Internal Schema Boundary & RPC Diagnostic (HTTP 404 on net._http_response)

> [!WARNING]
> **Incident (2026-09-01):** `agent-sre` attempted to query `supabase.from("net._http_response")` via the REST API. PostgREST only exposes the `public` schema by default, causing all queries targeting `net._http_response` to return `HTTP 404 Not Found`.

### Standard Rule:
Tables in non-public schemas (`net`, `cron`, `vault`) cannot be queried directly through PostgREST table endpoints (`/rest/v1/...`). 
- **Fix:** Create a `SECURITY DEFINER` function in the `public` schema (such as `public.check_http_response_errors()` or `public.check_cron_failures()`) and invoke it via `supabase.rpc("check_http_response_errors")`.

---

## ⚠️ 1L. Decommissioned Edge Function & External Ping Sweep (HTTP 401 Flooding)

> [!WARNING]
> **Incident (2026-09-01):** An external server in London (`18.169.92.26`) running a legacy `pg_net` cron fired HTTP POST requests to `https://ktezlusdkqlfdwqrldtn.supabase.co/functions/v1/agent-sniper` every minute without auth headers. Because `agent-sniper` was decommissioned and archived into `supabase/functions/_archive/agent-sniper`, the endpoint rejected the calls with `HTTP 401 Unauthorized`, generating ~1,440 false-alarm 401 log entries daily.

### Diagnostic Protocol & Standard Rule:
1. Scan ClickHouse `function_edge_logs` for high-frequency 401s or calls to archived functions (`agent-sniper`, `agent-scalper`):
   ```sql
   SELECT timestamp, event_message 
   FROM logs 
   WHERE source = 'function_edge_logs' 
     AND event_message NOT LIKE '% | 200 | %' 
     AND event_message NOT LIKE '% | 201 | %' 
   ORDER BY timestamp DESC LIMIT 30;
   ```
2. When decommissioning an Edge Function, ensure any legacy external callers receive a lightweight HTTP 200 status (`{ ok: true, status: "DECOMMISSIONED" }`) or unpublish the function completely from Supabase to prevent log pollution.
3. **Resolution Deployed (2026-09-10):** `supabase/functions/agent-sniper/index.ts` was deployed as a lightweight decommission stub returning HTTP 200 `{ ok: true, status: "DECOMMISSIONED" }`, immediately eliminating all 1,440 daily 401 log errors.

---

## ⚠️ 1M. MT5 EA HFT Micro-Scalping & Spread Invalidation (XAUUSD)

> [!WARNING]
> **Incident (2026-09-01):** Between 13:59 and 14:22 UTC, 8 rapid-fire Sell orders on `XAUUSD` were opened and closed in 0–3 seconds on the MT5 Master Account. `agent-news`/`agent-day` broadcasted `hft_bias: { "XAUUSD": "SHORT" }` via `pingHFTDirector()`, which `vps-poll` passed as `BIAS:SHORT` to the MT5 EA. The EA executed autonomous `HFT_NATIVE` market scalps using a hardcoded 20-point ($0.20) stop loss, which sits directly inside Exness's $0.20–$0.45 Gold spread, causing instant stop-outs/TPs on tick noise.

### Diagnostic Protocol & Standard Rule:
1. All live broker orders must strictly originate from verified `trade_opportunities` through `agent-trade`'s PAMM Execution Desk with dynamic ATR stops, account balance risk sizing, and single-trade isolation.
2. `vps-poll` permanently returns `BIAS:NEUTRAL` so the MT5 EA never fires unmanaged `HFT_NATIVE` blind scalps.
3. `pingHFTDirector()` in `agent-news` and `agent-day` is deprecated to logging-only, ensuring sentiment is consumed exclusively by AI councils.

---

## ⚠️ 1N. HTTP Response Silent Error Sweep (HTTP 200 with Unhandled Runtime Errors)

> [!CAUTION]
> **Incident (2026-09-04 & 2026-09-10):**
> 1. **2026-09-04:** Deno Edge Functions returned HTTP 200 status codes while the response body contained unhandled runtime exceptions (`{"error":"ReferenceError: strategy_applied is not defined"}`). Because `pg_net` and `pg_cron` only flag HTTP status >= 400 or transport timeouts, silent crashes bypassed standard cron failure checks.
> 2. **2026-09-10:** `agent-day` threw `ReferenceError: tp1 is not defined` at lines 2200 and 2219 when attempting to construct Trading Central alternative scenario targets (`targets: [tp1, tp2]`) before `finalTp1` was defined. Resolved in commit `345be7b` by referencing `finalTp1` and `finalTp2` consistently.

### Diagnostic Protocol & Standard Rule:
1. Scan `net._http_response` for silent exceptions in response bodies:
   ```sql
   SELECT id, status_code, created, substring(content from 1 for 200) as content_preview
   FROM net._http_response
   WHERE content ILIKE '%System Error%'
      OR content ILIKE '%ReferenceError%'
      OR content ILIKE '%TypeError%'
      OR content ILIKE '%Unhandled%'
   ORDER BY created DESC
   LIMIT 10;
   ```
2. When caught, inspect the associated edge function and ensure all internal catch blocks log `AGENT_CRASH` to `audit_log` with stack traces. Strict Deno TypeScript type-checking (`deno check`) must be run prior to deployment to verify all identifier scopes.

## ⚠️ 1P. pg_cron Diagnostic — Weekend 24/7 Position Manager & Crypto Trailing Stop Health Check

> [!CAUTION]
> **Incident (2026-09-06):** Crypto markets (`BTCUSD`, `ETHUSD`) trade 24/7, but `position-manager-poll` was scheduled as `*/5 * * * 1-5` (Monday to Friday only). As a result, position management was completely dormant over the weekend while `agent-swing-crypto` continued executing trades. Stop losses were never adjusted when trades moved into profit.

### Standard Rule:
1. `position-manager-poll` must ALWAYS be scheduled to run 7 days a week: `*/5 * * * *`.
2. `agent-news-poll` must ALWAYS be scheduled to run 7 days a week: `0 * * * *`.
3. Verify cron schedules in `cron.job`:
   ```sql
   SELECT jobname, schedule, active
   FROM cron.job
   WHERE jobname IN ('position-manager-poll', 'agent-news-poll');
   ```

---

## ⚠️ 1Q. Pre-Flight Market Hours Execution Guard (Preventing Broker Error 10018 on Webhook Handoffs)

> [!CAUTION]
> **Incident (2026-09-04 & 2026-09-06):** 
> 1. On Friday 2026-09-04 at 21:00 and 21:45 UTC, `NAS100` and `USDJPY` orders were submitted to MT5 and failed with `Code:10018 (Market Closed)` because legacy logic checked `hour >= 22` instead of the actual broker closure time of **Friday 21:00 UTC**.
> 2. On Sunday morning 2026-09-06 (09:07–09:09 UTC), breaking geopolitical news on crude oil triggered `agent-day` -> `agent-trade` via manual/webhook handoff. Because manual flags bypassed market checks, `UKOIL` orders were submitted while oil markets were closed, failing with MT5 error `Code:10018 (Market Closed)`.

### Asset-Class Trading Hours Standard Reference:
| Asset Class | Symbols | Open (UTC) | Close (UTC) | Daily Rollover Break |
|---|---|---|---|---|
| **Crypto** | `BTCUSD`, `ETHUSD` | Sunday 00:00 (24/7/365) | Saturday 24:00 (24/7/365) | None |
| **Forex** | `EURUSD`, `GBPUSD`, `USDJPY`, etc. | Sunday 22:05 | **Friday 21:00** | 21:55 – 22:05 UTC |
| **Commodities** | `XAUUSD`, `XAGUSD`, `UKOIL`, `USOIL` | **Sunday 23:00** | **Friday 21:00** | 21:00 – 22:15 UTC |
| **Equity Indices** | `US30`, `NAS100`, `SPX500`, `GER30`, `JP225` | Monday 06:00 | **Friday 21:00** | 21:15 – 22:15 UTC |
| **US Equities** | `AAPL`, `MSFT`, `NVDA`, `AMZN`, `TSLA`, `META`, `GOOGL` | **Mon-Fri 13:35** | **Mon-Fri 19:55** | Closed outside session |

### Standard Rules:
1. **Universal Market Open Filter:** In all signal generation engines (`agent-day`, `agent-swing`), market hours must be checked unconditionally: `if (!isManual && !isMarketOpen(symbol)) return;`.
2. **PAMM Execution Desk Pre-Flight Guard:** `agent-trade` must universally enforce `if (!isMarketOpen(signal.symbol))` before placing orders into `user_trades`. If the broker market is closed, immediately reject the signal with `Rejected by Execution Desk: Market is closed for <symbol>` to prevent broker rejection noise.
3. **Crypto Exemption:** `BTCUSD` and `ETHUSD` trade 24/7 (`isCrypto(symbol) === true`) and are exempt from market hour closures.

---

## ⚠️ 1R. Adaptive Limit Inversion Guard & Live Market Price Resolution (ReferenceError: currentPrice is not defined)

> [!CAUTION]
> **Incident (2026-09-07):** `agent-trade` crashed with `HTTP 500: Error: currentPrice is not defined` when processing limit order webhooks from `on_signal_execute`. The Adaptive Limit Order Inversion Guard evaluated `currentPrice > 0` and `defaultEntryPrice >= currentPrice` to auto-convert crossed limit orders to market orders, but `currentPrice` had not been fetched or defined in the `executeSignal` scope.

### Diagnostic Protocol & Standard Rule:
1. **Log & Response Body Inspection:** Query `net._http_response` for unhandled ReferenceErrors or 500 status codes:
   ```sql
   SELECT id, status_code, content, created
   FROM net._http_response
   WHERE status_code >= 500 OR content ILIKE '%ReferenceError%' OR content ILIKE '%currentPrice%'
   ORDER BY created DESC
   LIMIT 10;
   ```
2. **Live Market Price Fetching Standard:** When executing execution-desk guards (such as the Limit Inversion Guard or Spread Bounds Guard) inside `agent-trade`, always fetch the latest market bar from `market_data_pti`:
   ```typescript
   const recentBars = await fetchRecentBars(supabase, signal.symbol, 1);
   const currentPrice = recentBars.length > 0 ? recentBars[recentBars.length - 1].c : (defaultEntryPrice || 0);
   ```
3. **Full Deno Typecheck Enforcement:** Ensure all Edge Functions strictly pass `deno check --import-map=supabase/functions/import_map.json <file>` prior to deployment to catch undeclared variables and type mismatches.

---

## ⚠️ 1S. Stale PENDING_APPROVAL Signal Expiration & 24h Auto-Reconciliation Standard

> [!CAUTION]
> **Incident (2026-09-10):** 20 trade opportunities generated by `agent-swing` (with `isManual = true`) sat in `status = 'PENDING_APPROVAL'` for 1–4 days (from Sep 6 to Sep 9) without being reviewed or expired. Because `agent-sre` only checked for orphaned `PUBLISHED` and `APPROVED` signals, aged unreviewed signals remained permanently in limbo, creating a severe operational risk of executing stale entries if manually approved days later after market structure evolved.

### Diagnostic Protocol & Standard Rule:
1. Query `trade_opportunities` for aged `PENDING_APPROVAL` records older than 24 hours:
   ```sql
   SELECT id, symbol, side, timeframe, status, created_at
   FROM trade_opportunities
   WHERE status = 'PENDING_APPROVAL'
     AND created_at < NOW() - INTERVAL '24 hours';
   ```
2. **Auto-Healing by Agent SRE (Probe 4B-2):** `agent-sre` automatically sweeps `trade_opportunities` every hour and transitions any `PENDING_APPROVAL` signal older than 24 hours to `status = 'EXPIRED'`, logging an auto-remediation record:
   ```sql
   UPDATE trade_opportunities
   SET status = 'EXPIRED',
       ai_risks = 'Aged PENDING_APPROVAL signal expired after 24h without manual review (agent-sre)',
       closed_at = NOW()
   WHERE status = 'PENDING_APPROVAL'
     AND created_at < NOW() - INTERVAL '24 hours';
   ```
3. All diagnostic scripts (`scripts/full_health_audit.sql`) must include `Aged PENDING_APPROVAL (>24h)` in the `orphaned_signals` union.

---

## ⚠️ 1T. Database Trigger Webhook Secret Synchronization & Dual-Header Auth (HTTP 401 Prevention)

> [!CAUTION]
> **Incident (2026-09-11):** 43 consecutive database trigger calls from Postgres (`trigger_trade_executor`, `trigger_telegram_broadcast`, `handle_rejected_signal`) failed with `HTTP 401 Unauthorized`. The triggers retrieved `webhook_secret` from `vault.decrypted_secrets`, but the deployed Edge Functions environment (`WEBHOOK_SECRET`) was desynchronized and only permitted an old hardcoded value. This silently silenced automated Telegram broadcasts and auto-eject hooks.

### Standard Architecture Rules:
1. **Dual-Header Authentication Standard:**
   All database triggers invoking Edge Functions via `net.http_post` MUST pass BOTH:
   - `x-webhook-secret`: Retrieved from `vault.decrypted_secrets WHERE name = 'webhook_secret'`.
   - `Authorization`: `Bearer <service_role_key>` retrieved from `vault.decrypted_secrets WHERE name = 'service_role_key'`.
2. **No Hardcoded Secrets in Edge Functions:**
   The repository is public, so a secret written in code is a public password. `agent-trade` and `telegram-broadcast` accept only:
   - Matching `Deno.env.get("WEBHOOK_SECRET")`, which must equal the vault secret `invest_webhook_secret`
   - Valid Supabase Service Role Key Bearer Token
3. **Autonomous SRE Auditing (Probe 2C):**
   `agent-sre` invokes `public.check_vault_secrets_health()` RPC hourly to verify that both `webhook_secret` and `service_role_key` are present and valid in `vault.decrypted_secrets`.

---

## ⚠️ 1U. Check Constraint Enforcement on Opportunity Status (`trade_opportunities_status_check`)

> [!CAUTION]
> **Incident (2026-09-10):** Manual trade execution on `XAGUSD` crashed with `HTTP 500: new row for relation "trade_opportunities" violates check constraint "trade_opportunities_status_check"`. `agent-trade` attempted to mutate status to `"QUEUED"`, which is not an allowed status in PostgreSQL.

### Allowed Statuses:
The canonical PostgreSQL constraint enforces:
```sql
CHECK ((status = ANY (ARRAY['PENDING_APPROVAL', 'PUBLISHED', 'ACTIVE', 'EXECUTED', 'APPROVED', 'REJECTED', 'WON', 'LOST', 'EXPIRED'])))
```

### Standard Architecture Rules:
1. **Zero Invalid Status Mutations:**
   Edge Functions (`agent-trade`, `agent-day`, `agent-swing`, `agent-sre`) are strictly prohibited from writing arbitrary status values like `"QUEUED"`, `"CANCELLED"`, or `"CLOSED"` to `trade_opportunities`.
2. **VPS Queued Routing Status:**
   When trade opportunities are queued for MT5 VPS pickup, their status must transition to `ACTIVE` (with underlying `user_trades` legs marked `VPS_PENDING`).

---

## ⚠️ 1V. Macro Factor & USD Currency Basket Net Exposure Budgeting (CTA Standard)

> [!CAUTION]
> **Incident (2026-09-10 / 2026-09-11):** 12 out of 14 losses were caused by an unhedged 4x directional concentration in the US Dollar (concurrent Longs in `EURUSD`, `GBPUSD`, `NZDUSD` and Short `USDCHF`). When the Dollar rallied, all positions collapsed simultaneously, losing -$85.71.

### Standard Rule:
1. **Net Factor Decomposition:** All USD-quoted assets (`EURUSD`, `GBPUSD`, `AUDUSD`, `NZDUSD`, `XAUUSD`, `XAGUSD`, `BTCUSD` with weight -1, and `USDJPY`, `USDCHF`, `USDCAD` with weight +1) belong to the **USD Factor Basket**.
2. **Strict Risk Cap:** `agent-trade` and `agent-risk.ts` enforce that net directional USD exposure cannot exceed **2.0% of portfolio capital** ($20.42 on a $1,021 account) or a net of 2 concurrent directional legs.
3. If net USD exposure is saturated, any candidate signal proposing to increase risk in that same direction is rejected with:
   `Rejected by Execution Desk: Correlated USD Factor Risk Saturated. Portfolio already has <DIRECTION> net exposure (Cap: 2.0%).`

---

## ⚠️ 1W. Dynamic ATR Liquidity Sweep Buffers on Key Levels & Pivots

> [!WARNING]
> **Incident (2026-09-09 / 2026-09-10):** Trading Central signals set stops 0.3 to 3 pips below the pivot point (`stop: 1.34935` vs `pivot: 1.34965`). Normal market volatility and institutional liquidity sweeps routinely pierced the pivot by 5–10 pips before reversing, resulting in premature stopouts right at key turning points.

### Standard Rule:
1. When a signal references a key level or pivot point (`trading_central_levels.pivot_point` or `initial`), the stop loss MUST be buffered beyond the retail sweep zone:
   $$\text{Stop}_{\text{LONG}} = \text{Pivot} - \max(0.50 \times \text{ATR}_{14}, \text{MinBuffer})$$
   $$\text{Stop}_{\text{SHORT}} = \text{Pivot} + \max(0.50 \times \text{ATR}_{14}, \text{MinBuffer})$$
2. `agent-trade` dynamically widens the stop and proportionally recalculates volume so total dollar risk remains strictly within the 1% target budget.

---

## ⚠️ 1X. 12-Hour Asset Stop-Loss Cooldown (Anti-Revenge & Cascade Invalidation)

> [!CAUTION]
> **Incident (2026-09-09 / 2026-09-10):** Three consecutive `GBPUSD LONG` setups were executed within 34 hours following stopouts during a markdown regime. The serial re-entries generated **-$40.22** in cumulative losses.

### Standard Rule:
1. When a position stops out with status `LOST`, `agent-trade` and `agent-risk.ts` enforce a mandatory **12-hour cooldown period** for that asset in the same direction.
2. Candidate signals during this cooldown are automatically rejected with:
   `Rejected by Execution Desk: 12-Hour Stop-Loss Cooldown Active for <SYMBOL> <SIDE>. Previous trade stopped out in loss. Cooling down to prevent serial re-entry drag.`

---

## ⚠️ 1Y. Stale Trade Lifecycle & Alpha Decay Management

> [!TIP]
> **Incident (2026-09-11):** `ETHUSD` positions floated for 130 hours (5.4 days) despite having a planned holding horizon of 8–10 hours and being marked `Superseded by fresh AI signal`.

### Standard Rule:
1. **Alpha Decay Rule:** If an active position has exceeded its planned holding horizon and is marked `Superseded by fresh AI signal` for >48 hours, `agent-sre` (Probe 4L) automatically queues it for graceful liquidation (`VPS_CLOSE`).
2. This frees up tied margin, eliminates overnight financing drag, and prevents holding into adverse regime shifts.

---

## ⚠️ 1Z. PostgREST Embedded Join ID Requirement & Trailing Stop DB Synchronization

> [!CAUTION]
> **Incident (2026-09-11):** `agent-trade`'s Position Manager logged 79 consecutive `HTTP 400 Bad Request` errors:
> `GET /rest/v1/trade_opportunities?select=stop_plan_json&id=eq.undefined`
> The embedded join query `trade_opportunities(timeframe, entry_plan_json, stop_plan_json, take_profit_json)` omitted the `id` column. When winning trades triggered Early Breakeven (+0.35R) or Stepped Trailing Stops (+1.5R/+0.5R lock), `opp.id` evaluated to `undefined`, causing the DB update to fail and leaving the stop loss desynchronized in the database.

### Standard Architecture Rules:
1. **Explicit ID Selection in Embedded Joins:**
   Any PostgREST relation query on `trade_opportunities` MUST explicitly include `id`:
   ```ts
   // ✅ CORRECT: Explicitly select id in the relation
   .select(`
     id, meta_api_order_id, symbol, side, status, trade_type, user_id, open_price, created_at, opportunity_id,
     trade_opportunities (
       id, timeframe, entry_plan_json, stop_plan_json, take_profit_json
     )
   `)
   ```
2. **Defensive Target ID Resolution:**
   When mutating or querying parent opportunities, code must always fall back to `trade.opportunity_id`:
   ```ts
   const targetOppId = opp?.id || trade.opportunity_id;
   if (targetOppId) {
     await supabase.from("trade_opportunities").update({ stop_plan_json: updatedJson }).eq("id", targetOppId);
   }
   ```
3. **Diagnostic Query:**
   Inspect ClickHouse unified logs for any `undefined` parameter leaks:
   ```sql
   SELECT timestamp, event_message 
   FROM logs 
   WHERE source = 'edge_logs' 
     AND event_message LIKE '%id=eq.undefined%'
   ORDER BY timestamp DESC LIMIT 10;
   ```

---

## 2. Autonomous Agent Activity
Verify that the AI agents are actively evaluating the market and producing expected heartbeat logs.

**Health Checklist (Schedule Verification):**
Scan through the system and ensure everything is working as expected below:
- [ ] Agent News wakes up every hour, scans the news and attempts to generate S- and A- Tier trades based on news and fundamental analysis.
- [ ] Agent Swing wakes up every 4 hours, scans the market and attempts to generate S- and A- Tier swing trades.
- [ ] Agent Day wakes up every 30 minutes, evaluates the market based on Pivot Regimes and MACD, and generates S- and A- Tier intraday trades.
- [ ] VPS Bridge (`vps-poll`) is actively receiving heartbeat pings from the MT5 EA every 15 seconds without throwing 401 Unauthorized or 1003 timeouts.

**Last-Run Timestamp Check:**
Run this query to confirm agents have fired recently. If `agent-swing` has no `RESEARCH_RUN` entry in the last 4.5 hours during market hours, treat it as an outage:

```sql
SELECT
  payload_json->>'symbol' AS symbol,
  action,
  created_at
FROM audit_log
WHERE action = 'RESEARCH_RUN'
  AND created_at > NOW() - INTERVAL '2 hours'
ORDER BY created_at DESC
LIMIT 20;
```

- [ ] **Signal Generation (Trade Opportunities):** Query `trade_opportunities` to confirm recent evaluations have occurred within the last few hours.

```sql
SELECT symbol, side, status, confidence, created_at, ai_summary
FROM trade_opportunities
ORDER BY created_at DESC
LIMIT 10;
```

- [ ] **Event-Driven Signal Chain (Orphaned PUBLISHED):** Since `agent-news` instantly webhooks `agent-swing`, signals should transition from `PUBLISHED` to `APPROVED` or `REJECTED` within seconds. Check for signals stuck in `PUBLISHED` for more than 5 minutes. If found, it indicates one of three things: (1) the `pingAgentSwing` webhook from `agent-news` failed, (2) `agent-swing` crashed during execution, or (3) `agent-swing` encountered a logic gap where it evaluated the trade as `NONE` but failed to correctly update the original `PUBLISHED` row to `REJECTED`.

```sql
SELECT id, symbol, side, status, created_at
FROM trade_opportunities
WHERE status = 'PUBLISHED'
  AND created_at < NOW() - INTERVAL '5 minutes';
```

- [ ] **Pre-AI Guard Approvals:** Review `audit_log` for action `REJECTED_BY_RISK_PRE_AI`. While rejections are normal, an overwhelming 100% rejection rate may indicate a bugged technical indicator or misconfigured spread limit.

```sql
SELECT payload_json->>'symbol' AS symbol, payload_json->>'reason' AS reason, created_at
FROM audit_log
WHERE action = 'REJECTED_BY_RISK_PRE_AI'
  AND created_at > NOW() - INTERVAL '4 hours'
ORDER BY created_at DESC;
```

- [ ] **INFLECTION_POINT_WAIT Saturation Check:** If every signal for a given symbol is being rejected with `INFLECTION_POINT_WAIT`, this is **not always a bug** — it often means the market is in a tight post-event consolidation (e.g., post-FOMC). However, if it persists for more than 4 hours across all symbols, check:
  1. Is there an active `VOLATILITY_LOCKOUT` in `market_context`?
  2. Is the ATR unusually low (market halted or thin)?
  3. Did a major central bank event just occur? If yes, the 0.5% threshold may need a temporary override.

```sql
-- Check for active volatility lockout
SELECT * FROM market_context
WHERE macro_bias = 'VOLATILITY_LOCKOUT'
  AND expires_at > NOW();
```

- [ ] **Global Abort & Isolation Locks:** Verify that emergency circuit breakers (`KILL_SWITCH_TRIGGERED`) haven't triggered an unintended global system pause. Query `system_settings` (`auto_trading_enabled`) and `audit_log` to ensure no permanent isolation locks have been placed on key assets like `XAUUSD` or `BTCUSD` unless macro events dictate so.

### 🧠 Agent Cognitive Engine & Structural Guardrails
- [ ] **News-Augmented Signal Confidence:** Verify the handoff pipeline between `agent-news` and `agent-swing`. Check `trade_opportunities` generated by `agent-swing` for fundamental catalyst boosts; look for `pendingNewsId` or news sentiment references in the `ai_summary`.
- [ ] **Multi-Timeframe Confluence Filter:** Confirm that `agent-swing` is actively pulling and analyzing 4H and Weekly macro trends to validate 30m entries before approving any S-Tier signals.
- [ ] **Structural Guardrails (OB/FVG/Sweeps):** Review recent S-Tier `trade_opportunities` to ensure that Fibonacci executions are explicitly paired with Order Blocks, Fair Value Gaps, or Liquidity Sweeps.
- [ ] **Adaptive ATR Compression:** Monitor `market_context` to verify that ATR expansion and contraction bounds are actively adjusting based on whether the market is assessed as being in `CHOP` or `TRENDING` conditions.

---

## ⚠️ 2E. Schema Standard — trade_opportunities Column Types (model_id UUID vs source Text)

> [!WARNING]
> **Incident (2026-09-01):** `agent-day` queried `.eq("trade_opportunities.model_id", "agent-day")` in Phase 1B Runner Handoff, resulting in PostgreSQL error `22P02 invalid input syntax for type uuid: "agent-day"` (HTTP 400 Bad Request) because `model_id` is a UUID column.

### Standard Rule:
- `model_id` (UUID): Used strictly for referencing registered ML model version UUIDs. Never insert string agent identifiers like `"agent-day"` into `model_id`.
- `source` (TEXT): Stores the string agent identifier generating the signal (`'agent-day'`, `'agent-swing'`, `'agent-news'`).
- Always query `.eq("trade_opportunities.source", "agent-day")` when filtering by agent name.

---

## ⚠️ 2F. Schema Standard — trade_opportunities Side Check Constraint ('LONG' | 'SHORT')

> [!WARNING]
> **Incident (2026-09-01):** When `agent-swing` evaluated a high-confidence setup with low R:R, it flagged `recommended_direction = "REQUIRE_LTF_DRILLDOWN"`. When inserting into `trade_opportunities` and `shadow_ledger`, the raw string `"REQUIRE_LTF_DRILLDOWN"` was passed to `side`, violating the check constraint `trade_opportunities_side_check` (which strictly permits only `'LONG'` and `'SHORT'`).

### Standard Rule:
- In `trade_opportunities` and `shadow_ledger`, `side` must always be normalized to strictly `'LONG'` or `'SHORT'`.
- When an agent sets `recommended_direction` to `"REQUIRE_LTF_DRILLDOWN"`, it must:
  1. Determine the underlying macro direction bias (`"LONG"` or `"SHORT"`).
  2. Queue the symbol to `trade_watchlists` for precision entry drilldown.
  3. Mark the opportunity as `REJECTED` (or `PENDING_DRILLDOWN`) with `side` set to the normalized `"LONG"` or `"SHORT"` direction.

---

## ⚠️ 2G. Market Data Fallback — MetaAPI Broker Symbol Alias Resolution

> [!WARNING]
> **Incident (2026-09-01):** When `agent-day` or `agent-swing` fell back to MetaAPI market data for global indices and commodities (`NAS100`, `GER30`, `SPX500`), MetaAPI returned `HTTP 500: Symbol NAS100 does not exist` because the broker (Exness) names these symbols `USTEC`, `DE30`, `US500` on the server.

### Standard Rule:
In `packages/execution/index.ts` (`fetchPaperBars`), all fallback market data requests must iterate over candidate broker symbol aliases before failing:
- `NAS100` -> `['NAS100', 'USTEC', 'USTECm', 'USTEC_m', 'NAS100m']`
- `GER30` -> `['GER30', 'DE30', 'DE30m', 'DE30_m', 'GER30m', 'GER40']`
- `SPX500` -> `['SPX500', 'US500', 'US500m', 'US500_m', 'SPX500m']`
- `JP225` -> `['JP225', 'JP225m', 'NIKKEI', 'JPN225']`
- `US30` -> `['US30', 'US30m', 'DJ30', 'WS30']`
- `UKOIL` -> `['UKOIL', 'UKOILm', 'BRENT']`
- `USOIL` -> `['USOIL', 'USOILm', 'WTI']`

---

## ⚠️ 2H. Mandatory Dynamic ATR Stop Floor

> [!CAUTION]
> **Incident (2026-09-02):** A 1D Swing trade on `USDCAD` had an ultra-tight stop loss placed only 7.7 pips away ($0.18\times\text{ ATR}$) due to pivot anchoring, causing the trade to be stopped out by standard spread variance in 2 minutes.

### Standard Rule:
- **1D Swing Trades (`agent-swing`):** Minimum stop distance must strictly satisfy $\text{Stop Distance} \ge 1.0\times\text{ ATR}(14)$ (minimum 25–35 pips on Forex majors).
- **30m Day Trades (`agent-day`):** Minimum stop distance must strictly satisfy $\text{Stop Distance} \ge 1.10\times\text{ ATR}(14)$.
- Strategy engines must verify this floor *after* any limit optimization adjustments before persisting `stop_plan_json`.

---

## ⚠️ 2I. Base/Quote Currency Exposure & Conflict Guard

> [!CAUTION]
> **Incident (2026-09-02):** The portfolio held strong profitable Bullish JPY exposure on `EURJPY` SHORT and `USDJPY` SHORT (+$80.43 net), but simultaneously opened `GBPJPY` LONG (Bearish JPY), creating an intra-portfolio currency conflict that resulted in an avoidable -$16.90 loss on GBPJPY.

### Standard Rule:
- In `packages/strategy/agent-risk.ts` (`validateGlobalSignal`), all forex and commodity pairs are decomposed into their Base and Quote currencies:
  - `EURUSD` LONG $\rightarrow$ $+1\text{ EUR}, -1\text{ USD}$
  - `USDJPY` SHORT $\rightarrow$ $-1\text{ USD}, +1\text{ JPY}$
  - `EURJPY` SHORT $\rightarrow$ $-1\text{ EUR}, +1\text{ JPY}$
- If the portfolio's net active exposure on a specific currency is $|\text{Exposure}| \ge 2$, any new candidate trade proposing an exposure with the **opposite sign** on that currency is strictly rejected with `REJECTED: Currency Exposure Conflict`.

---

## ⚠️ 2J. Momentum-Aware Limit Clamping & Commodity Rollover Blackout

> [!WARNING]
> **Incident (2026-09-01, 2026-09-02):** 
> 1. In high-momentum breakouts (`SPX500`, `UKOIL`), the Adaptive Limit Solver insisted on a deep 50% pullback limit, letting price run directly to TP while orders expired unfilled.
> 2. On 2026-09-01 at 21:30 UTC, a `UKOIL` order failed with MT5 Error `10018 (Market Closed)` during the daily oil maintenance rollover window.

### Standard Rule:
- **Momentum-Aware Clamping & Adaptive TP Expansion:** When $\text{ADX} \ge 25$, Volume Ratio $\ge 1.20$, or breakout strategy is detected, `calculateInstitutionalTradingCentralLevels()` clamps limit offsets to $\le 0.10\times\text{ ATR}$ from market price and adaptively expands `tp2` along Fibonacci extension levels ($127.2\%$ or $161.8\%$) to satisfy the institutional $\ge 1:1.75\text{ R:R}$ requirement without missing fills.
- **Commodity Rollover Blackout:** `agent-day` skips order generation for `UKOIL` and `USOIL` between `21:00 UTC` and `22:15 UTC` daily.

---

## ⚠️ 2K. Central Bank Currency Intervention & Sovereign Yield Lockout Guard

> [!CAUTION]
> **Incident (2026-09-02):** On 2026-09-02, `EURJPY` Long orders opened during active Bank of Japan (BOJ) currency intervention headlines. While technicals showed a minor 61.8% Fibonacci support bounce, institutional yen buying driven by central bank intervention drove an immediate stop-out.

### Standard Rule:
In `packages/strategy/agent-risk.ts`, `validateCentralBankIntervention()` scans `system_settings` (`macro_oracle_context`, `macro_scout_processed_news`) and live breaking headlines for active central bank intervention keywords (e.g., `BOJ intervention`, `Yen intervention`, `unannounced rate hike`, `currency defense`, `SNB intervention`, `hawkish Fed yield surge`). Any trade opposing sovereign intervention flow is strictly vetoed in the Pre-AI risk filter gate (`REJECTED_BY_RISK_PRE_AI`).

---

## ⚠️ 2L. Cross-Asset Contract Size & Sizing Sanity (JP225, Multi-Asset CFDs)

> [!CAUTION]
> **Incident (2026-09-04):** `JP225` (Nikkei 225) swing signals were systematically rejected by `agent-trade`'s 10% Account Blowout Protection ($1,448,080 calculated risk on 0.01 lot position vs $110 max permitted risk). `contractSizes` lacked `JP225: 1` and defaulted to `100,000` units without converting Yen quotes to USD (dividing by USDJPY ~145.0).

### Standard Rule:
In `supabase/functions/agent-trade/index.ts` and `packages/strategy/agent-risk.ts`:
1. All traded symbols must have explicit contract size entries:
   - Forex Majors & Crosses: `100,000`
   - `XAUUSD`: `100` (oz)
   - `XAGUSD`: `5,000` (oz)
   - `BTCUSD`: `1` (coin)
   - `ETHUSD`: `1` (coin)
   - `UKOIL` / `USOIL`: `1,000` (barrels)
   - `NAS100` / `US30` / `SPX500` / `GER30`: `1` (index point)
   - `JP225`: `1` (index point in JPY, requiring division by `USDJPY` price ~145.0 to yield USD risk)
2. Always sanity-check calculated lot risk: `lotRiskUsd` for 0.01 lot on any standard index or commodity setup should not exceed ~$15–$50 on normal ATR parameters.

---

## ⚠️ 2N. Active Position Exposure & Stacking Concurrency Guard (Preventing Code:10019 Margin Exhaustion)

> [!CAUTION]
> **Incident (2026-09-06):** `agent-swing-crypto` runs on a 3-hour cron. Over 18 hours, it successively generated 4 consecutive pairs of `ETHUSD` LONG swing setups without verifying whether prior trades were still open. The accumulated exposure exceeded 0.48 lots, draining account free margin and causing the broker to reject subsequent legs with `Code:10019 (Insufficient Free Margin)`.

### Standard Rule:
1. **Pre-Evaluation Concurrency Guard:** Both `agent-swing` (Layer -0.5) and `agent-day` must query `user_trades` before performing AI evaluations:
   ```typescript
   const { data: activeTrades } = await supabase
     .from("user_trades")
     .select("id, status, trade_type")
     .eq("symbol", symbol)
     .in("status", ["OPEN", "PENDING", "VPS_PENDING", "VPS_PROCESSING"]);

   if (activeTrades && activeTrades.length > 0 && !isManual) {
     console.log(`[Exposure Guard] Skipping ${symbol}: Active position already open (${activeTrades.length} legs).`);
     return;
   }
   ```
2. **Execution Desk Duplicate Veto:** `agent-trade` enforces an identical guard at the routing layer: if an active trade for another opportunity already exists on the same symbol, the trade is rejected with `Rejected by Execution Desk: Active position already exists for <symbol>. Preventing duplicate margin exposure.`
3. **Autonomous SRE Audit:** `agent-sre` Probe 4I audits symbol stacking hourly and alerts if more than 2 distinct opportunities are active on the same symbol.

---

## ⚠️ 2O. AI Model Output Token Truncation & JSON Parse Resiliency

> [!CAUTION]
> **Incident (2026-09-08):** `agent-day` and `agent-swing` experienced `API_TIMEOUT` / JSON parsing failures (`Unterminated string in JSON`, `Expected ',' or '}' after property value`, `Unterminated fractional number`) during market evaluations on `UKOIL`, `XAUUSD`, `GER30`, and `SPX500`. 
> 
> **Root Cause:** `max_output_tokens` was hardcoded to `1000`. When `gpt-4o-mini` generated extensive structured rationales (`thought_process`, `rejection_math_proof`, `rationale`, `structural_confirmation`), the token ceiling was breached mid-payload, cutting off valid JSON closure.
> 
> **Resolution & Upgrade:** Raised `max_output_tokens` to `2500` and upgraded all agents to **GPT-6 Astra** (`gpt-6-astra`) via dynamic `OPENAI_MODEL` environment configuration.

### Standard Rules & Mitigations:
1. **Token Allocation Ceiling:** `max_output_tokens` in `agent-day/index.ts` and `agent-swing/index.ts` must be configured to at least `2500` to provide ample buffer for multi-layer institutional reasoning. `agent-news/index.ts` must use at least `500` tokens.
2. **Resilient JSON Parse Repair:** Before failing on unhandled syntax errors, edge functions must execute automated string quote and brace repair to close open JSON blocks and extract valid properties:
   ```typescript
   let args: any;
   try {
     args = JSON.parse(toolCall.arguments);
   } catch (parseErr: any) {
     console.warn(`[Responses API] Direct JSON.parse failed for ${symbol}: ${parseErr.message}. Attempting resilient repair...`);
     let rawArgs = (toolCall.arguments || "").trim();
     const quoteCount = (rawArgs.match(/(?<!\\)"/g) || []).length;
     if (quoteCount % 2 !== 0) rawArgs += '"';
     const openBraces = (rawArgs.match(/{/g) || []).length;
     const closeBraces = (rawArgs.match(/}/g) || []).length;
     for (let b = 0; b < openBraces - closeBraces; b++) rawArgs += "}";
     args = JSON.parse(rawArgs);
   }
   ```
3. **Diagnostic Query:**
   ```sql
   SELECT created_at, action, payload_json->>'symbol' AS symbol, payload_json->>'reason' AS reason, payload_json->>'error' AS error
   FROM audit_log
   WHERE action = 'API_TIMEOUT' AND created_at > NOW() - INTERVAL '48 hours'
   ORDER BY created_at DESC;
   ```

---

## ⚠️ 2P. US Equities Lot Capping & Sector Correlation Basket (Preventing MARGIN_LEVEL_BELOW_300)

> [!CAUTION]
> **Incident (2026-09-08):** At US market open (13:30/14:38 UTC), `agent-swing-stocks-daily` simultaneously originated multiple US equity setups (`TSLA`, `AAPL`, `NVDA`) with 0.15 lots each (0.11 + 0.04). Because US equities were missing from `assetLotCaps` in `agent-trade/index.ts` (defaulting to 0.20 lots) and not grouped in `correlationGroups`, the simultaneous entries demanded >$1,000 margin on a ~$1,184 account, triggering MT5 pre-flight margin rejections (`MARGIN_LEVEL_BELOW_300`).

### Standard Rules:
1. **Asset Lot Caps for Equities:** `assetLotCaps` in `agent-trade/index.ts` must explicitly cap US stocks (`AAPL`, `TSLA`, `NVDA`, `AMZN`, `MSFT`, `META`, `GOOGL`) to `0.02` lots per leg.
2. **Equities Correlation Basket:** `correlationGroups` across `agent-trade`, `agent-swing`, and `agent-day` must include `["AAPL", "TSLA", "NVDA", "AMZN", "MSFT", "META", "GOOGL"]` to enforce a 0.5x risk modifier or veto contradictory directional exposure across US tech equities.

## ⚠️ 2Q. Pre-Prompt Zero-Token Geometric Gate (R:R >= 1.75 Hurdle)

> [!CAUTION]
> **Incident (2026-09-10):** Signals were generated with structurally defective risk-reward geometry (e.g. `XAGUSD SHORT` with 0.56:1 R:R, and `UKOIL` with 0.61:1 R:R) where entries were located right above major structural support floors. The system incurred token costs calling OpenAI only to have the Execution Desk reject the setup post-hoc.

### Standard Rule:
In `agent-day/index.ts` and `agent-swing/index.ts`, candidate Entry, Stop Loss, and nearest opposing structural hurdles (S/R, Pivots, Channels, Fib extensions) are evaluated in pure TypeScript *before* calling the LLM:
$$\text{Planned R:R} = \frac{|\text{Target Price} - \text{Entry Price}|}{|\text{Entry Price} - \text{Stop Price}|} \ge 1.75$$
If the structural target headroom cannot mathematically deliver $\ge 1.75\text{ R:R}$ due to immediate opposing support/resistance, the candidate is deterministically discarded with `Zero-Token Pre-Filter: Structural R:R hurdle insufficient`, skipping the LLM entirely.

---

## ⚠️ 2R. Sibling Agent Consensus & Inter-Agent Conflict Shield (4-Hour Window)

> [!CAUTION]
> **Incident (2026-09-10):** Within 47 seconds at 17:54 UTC, `agent-day` generated `UKOIL SHORT` while `agent-swing` generated `UKOIL LONG`. Furthermore, `agent-swing` generated `SPX500 LONG` and `US30 SHORT` within 3 seconds of each other. Sibling agent cannibalization created conflicting directional exposure, paying double spread and fee friction while neutralizing portfolio edge.

### Standard Rule:
In `packages/strategy/agent-risk.ts` (`validateSiblingAgentConsensus`):
1. **Exact Symbol Opposing Shield:** Scans `trade_opportunities` for active, queued, or approved signals on the same symbol within the last 4 hours. If an opposing direction signal exists, the candidate is rejected with `REJECTED: Sibling Agent Conflict Shield on <symbol>`.
2. **Correlated Index & Energy Shield:** Cross-checks correlation baskets (`EQUITY_INDICES`, `ENERGY`). Proposing a `SHORT` on `US30` or `NAS100` when `SPX500` is active `LONG` is strictly rejected with `REJECTED: Sibling Agent Correlation Conflict Shield`.

---

## ⚠️ 2S. 2-Hour Symbol Generation Debounce & Anti-Burst Lockout

> [!CAUTION]
> **Incident (2026-09-10):** Between 17:54 and 18:46 UTC, 20 signals were generated in under an hour. `XAGUSD SHORT` was spammed 6 times within 38 minutes, flooding the review queues and consuming duplicate execution resources.

### Standard Rule:
In `packages/strategy/agent-risk.ts` (`validateSymbolGenerationDebounce`):
Once an opportunity is generated for a symbol with status `APPROVED`, `PENDING_APPROVAL`, `ACTIVE`, or `QUEUED`, an automated **2-hour generation debounce** is enforced for that symbol across all agents. Subsequent signal generation runs skip the symbol until the active setup executes, invalidates, or passes the 2-hour window.

---

## ⚠️ 2T. Account-Aware Dynamic Maximum Stop Bounds (2.0% Equity Cap)

> [!CAUTION]
> **Incident (2026-09-10):** Signal #20 on `UKOIL` proposed a 447-point stop ($4.47 distance). With a 1,000 bbl contract size, the smallest allowable broker lot (0.01 lot) risked **$44.70**, representing **4.4%** of a $1,020 account. The execution desk was forced to reject the trade for breaching the 10% blowout cap.

### Standard Rule:
In `packages/strategy/agent-risk.ts` (`validateAccountStopBounds`), stop loss distances are bounded by master account equity:
$$\text{Max Allowable Stop Distance} = \frac{\text{Capital} \times 0.02}{0.01 \times \text{PointValue}}$$
For `UKOIL` (1,000 bbl contract, $10/point on 0.01 lot) on a $1,020 account, the stop distance is hard-capped at **$2.04 (204 points)**. Candidates requiring wider stops must either tighten into a discount entry or be discarded pre-AI.

---

## ⚠️ 2U. Schema Standard — market_context Constraint & Column Compliance (Lockouts, Timeframe, Upserts)

> [!CAUTION]
> **Incident (2026-09-11):** 64 consecutive `HTTP 400 Bad Request` errors occurred across `vps-callback` and `agent-day` on `market_context` mutations:
> 1. `vps-callback` attempted to write `macro_bias: "VELOCITY_LOCKOUT"`, but the database check constraint `market_context_macro_bias_check` was restricted to `('BULLISH', 'BEARISH', 'NEUTRAL')`. Furthermore, it omitted the `NOT NULL` columns `agent_persona` and `timeframe`.
> 2. `agent-day` attempted to write `macro_bias: "VOLATILITY_LOCKOUT"` (also violating the check constraint) and omitted `timeframe`, while using `.upsert(..., { onConflict: "symbol,agent_persona" })` where no corresponding unique constraint existed.

### Standard Architecture Rules:
1. **Permitted Macro Biases:**
   The `market_context_macro_bias_check` constraint permits:
   `'BULLISH'`, `'BEARISH'`, `'NEUTRAL'`, `'VOLATILITY_LOCKOUT'`, `'VELOCITY_LOCKOUT'`.
2. **Mandatory Non-Null Fields:**
   Any insert to `market_context` MUST provide:
   - `timeframe`: (e.g. `'30m'`, `'M1'`, `'4h'`).
   - `agent_persona`: (e.g. `'AGENT_DAY'`, `'MACRO_SCOUT'`, `'AGENT_SWING'`).
   - `symbol`: canonical instrument symbol.
   - `macro_bias`: one of the permitted enum strings.
   - `expires_at`: ISO timestamp for automatic cache invalidation.
3. **Safe Upsert / Idempotency Pattern:**
   Do not call `.upsert(..., { onConflict: 'symbol,agent_persona' })` unless an explicit database UNIQUE index exists on those exact columns. Instead, use an expire-then-insert pattern:
   ```ts
   // Invalidate prior active lockouts for symbol & persona
   await supabase
     .from("market_context")
     .update({ expires_at: new Date().toISOString() })
     .eq("symbol", symbol)
     .eq("agent_persona", persona)
     .gt("expires_at", new Date().toISOString());

   // Insert fresh context row with complete schema fields
   await supabase
     .from("market_context")
     .insert({
       symbol,
       agent_persona: persona,
       macro_bias: "VOLATILITY_LOCKOUT",
       timeframe: "30m",
       expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
       narrative: "Extreme ATR expansion lockout",
     });
   ```

---

## ⚠️ 2V. Schema Standard — trade_opportunities UUID Column Typing on Contingent Reversals

> [!CAUTION]
> **Incident (2026-09-11):** When `agent-trade`'s execution engine evaluated an immediate contingent flip / alternative scenario upon stop-out, it attempted:
> `model_id: "agent-trade-contingent-flip"`
> Because `model_id` in `trade_opportunities` is strictly typed `UUID` referencing AI models, Postgres rejected the insertion with `22P02 invalid input syntax for type uuid: "agent-trade-contingent-flip"`.

### Standard Rule:
- `model_id` (UUID): Exclusively for registered AI model UUIDs (or `null` for heuristic / programmatic orders).
- `source` (TEXT): Free-form string identifier for the signal generator (e.g. `'agent-day'`, `'agent-swing'`, `'agent-trade'`, `'agent-news'`).
- In contingent flip insertions:
  ```ts
  // ✅ CORRECT: Leave model_id as null, store routing identifier in source and metadata
  await supabase.from("trade_opportunities").insert({
    symbol: trade.symbol,
    side: opposingSide,
    source: "agent-trade",
    model_id: null,
    status: "APPROVED",
    ai_summary: `Contingent flip triggered by stop-out on trade ${trade.id}`,
    // ...
  });
  ```

---

## ⚠️ 3A. Trade Execution — Status Mismatch (Orphaned PENDING)

> [!WARNING]
> **Incident (2026-08-04):** Trades were successfully inserted by `agent-trade` but never picked up by the MT5 VPS EA because they were inserted with `status = 'PENDING'`, but the EA was explicitly polling for `status = 'VPS_PENDING'`.

Check for orphaned signals that are stuck in the database and being ignored by the Execution EA:

```sql
SELECT id, symbol, status, created_at 
FROM user_trades 
WHERE status = 'PENDING' 
  AND created_at < NOW() - INTERVAL '1 hour';
```

If this query returns rows, investigate a routing failure or a hardcoded status mismatch between the edge function inserts and the `vps-poll` fetch logic.

---

## ⚠️ 3B. Trade Execution — MT5 Execution Errors (10013, 10014, 10015, 10016, 10018, 10019)

> [!WARNING]
> **Incident (2026-08-04, 2026-08-10, 2026-08-24, 2026-08-25, 2026-09-02):** 
> - **Code 10013 (Invalid Request / Symbol Not Found):** Global indices like `SPX500` and `NAS100` failed execution on MT5 because the broker (Exness) uses custom symbol names (`US500`, `USTEC`, `DE30`).
> - **Code 10014 (Invalid Volume):** The strategy logic split the minimum lot size (0.01) into two legs (0.005 lots each) and also incorrectly sent `0.01` lots for indices like `US30` which actually require a minimum of `0.1` lots on some brokers. MetaTrader 5 strictly enforces minimum lot sizes and increments, and instantly rejected the trades with `TRADE_RETCODE_INVALID_VOLUME`.
> - **Code 10015 (Invalid Price / Slipped Breakout Entry):** On 2026-08-24, an S-Tier `BUY STOP` order on `BTCUSD` was rejected with `TRADE_RETCODE_INVALID_PRICE` because live market price had already moved past the breakout entry level before order placement.
> - **Code 10016 (Invalid Stops / TP Direction Inversion):** On 2026-08-25, an A-Tier EURUSD LONG trade's companion RUNNER leg was rejected with `TRADE_RETCODE_INVALID_STOPS` because `tp3` was set to `1.13` (below the entry price of `1.16` on a BUY order). The primary SWING leg succeeded using `tp2 = 1.17`, but the RUNNER leg failed.
> - **Code 10018 (Market Closed):** On 2026-09-01 at 21:30 UTC, a `UKOIL` order failed because the energy market was closed during the daily rollover maintenance window.

Monitor for execution blocks on the broker side:

```sql
SELECT id, symbol, volume, error_message, created_at 
FROM user_trades 
WHERE status = 'FAILED' 
ORDER BY created_at DESC;
```

If this query returns rows, investigate the error code:
- **Code 10013 (Invalid Request / Symbol Alias Mismatch):** The asset symbol requested by the cloud agent (e.g. `SPX500`, `NAS100`, `GER30`) does not match the broker's exact symbol name on MT5 (e.g. `US500`, `USTEC`, `DE30`). Verify that `vps-poll` translates canonical symbols to broker symbols and `RaineInvestEA.mq5`'s `ResolveBrokerSymbol()` helper is active (Section 3K).
- **Code 10014 (Invalid Volume):** Ensure that the volume algorithms in `agent-trade` and `agent-news` enforce a strict mathematical floor against a dynamic `volumeStep` mapping (e.g. `US30 = 0.1`, `BTCUSD = 0.01`), rather than hardcoding `0.01` universally.
- **Code 10015 (Invalid Price / Stale Breakout Entry):** A pending stop/limit order (e.g., `BUY STOP` or `SELL STOP`) had an entry price that was invalid relative to current market Ask/Bid. When this occurs, ensure the parent `trade_opportunities` status is updated to `REJECTED` rather than remaining stuck in `APPROVED`, and check that `agent-trade` validates live price against order type prior to placing pending orders.
- **Code 10016 (Invalid Stops / Wrong TP Direction on Multi-Leg Trades):** The Stop Loss or Take Profit was placed too close to the entry price or on the wrong side. Verify the **3-Layer TP Direction Validation**: Ensure `agent-swing`, `agent-trade` (Execution Guard 1), and `vps-poll` validate that for LONG trades all TP targets satisfy `tp > entry`, and for SHORT trades `tp < entry`.
- **Code 10018 (Market Closed):** The order was submitted during weekend closure or the daily 21:00–23:00 UTC maintenance roll-over window. `agent-day` and `agent-swing` market session guards should block signal generation during closed sessions.
- **Code 10019 (No Money):** The user's account had insufficient free margin to open the required volume. This is working as intended to protect against margin calls if the account is overleveraged.

---

## ⚠️ 3C. Trade Execution — MT5 EA & VPS Health Diagnostics

> [!WARNING]
> The MT5 Expert Advisor (EA) running on the local Windows VPS is strictly responsible for opening new positions with zero-latency. If the EA dies, trades will queue up indefinitely.

Check these three metrics to ensure the VPS is actively connected and executing:

### Step 1 — Check VPS Heartbeat
The EA pings `vps-poll` every 15 seconds. Ensure the heartbeat is fresh:
```sql
SELECT user_id, vps_last_heartbeat, 
       ROUND(EXTRACT(EPOCH FROM (NOW() - vps_last_heartbeat)) / 60, 1) as minutes_since_last_ping
FROM user_risk_settings
WHERE vps_last_heartbeat IS NOT NULL;
```
- ❌ **FAILED:** If `minutes_since_last_ping` > 1.0, the EA has crashed or the VPS lost internet.

### Step 2 — Check VPS Data Streaming
The EA streams closed 30m candles to `vps-market-feed` to update the AI context:
```sql
SELECT symbol, timeframe, MAX(ts) as last_candle_pushed
FROM market_data_pti
GROUP BY symbol, timeframe
ORDER BY last_candle_pushed DESC
LIMIT 10;
```
- ❌ **FAILED:** If `last_candle_pushed` is older than ~35 minutes for **actively traded symbols** (like `XAUUSD`, `BTCUSD`, `US30`, `UKOIL`), the EA chart is frozen or the data stream is broken.
- *Note: You may see older timestamps for symbols like `EURUSD` or `SPY`. This is completely normal if the agent responsible for trading them (e.g., `agent-scalper`) has been archived or deprecated.*

### Step 3 — Check Execution Queue Bottleneck
When `agent-trade` generates a signal, it creates a `VPS_PENDING` trade. The EA should instantly pick this up.
```sql
SELECT id, symbol, status, created_at,
       ROUND(EXTRACT(EPOCH FROM (NOW() - created_at)) / 60, 1) as minutes_stuck
FROM user_trades
WHERE status = 'VPS_PENDING'
ORDER BY created_at ASC;
```
- ❌ **FAILED:** If any trade has `minutes_stuck` > 1.0, the EA is failing to execute trades (e.g. MetaTrader disconnected from broker or Auto-Trading is turned off).

---

---

## ⚠️ 3D. Trade Execution — Stale Data Execution Bypass (The 26-Hour Freeze)

> [!CAUTION]
> **Incident (2026-08-19):** The MT5 VPS EA froze but continued sending heartbeat pings. The central database recorded a `vps_last_heartbeat` within 60 seconds, but `market_data_pti` was stuck on a 26-hour-old candle. Because `fetchPaperBars` had a relaxed 7-day weekend cache validity, the AI swallowed the 26-hour-old data as "live", failed to find any valid structural setups, and silently aborted trading operations.

If the system has gone unusually quiet, verify that the AI is not being poisoned by a stale VPS data feed:

### Step 1 — Verify Cache Freshness vs Heartbeat
Run this query to ensure the data stream matches the heartbeat:

```sql
SELECT 
  (SELECT vps_last_heartbeat FROM user_risk_settings LIMIT 1) as heartbeat,
  symbol,
  MAX(ts) as last_candle_pushed,
  ROUND(EXTRACT(EPOCH FROM (NOW() - MAX(ts))) / 3600, 1) as hours_stale
FROM market_data_pti
GROUP BY symbol
ORDER BY hours_stale DESC
LIMIT 10;
```

- ❌ **FAILED:** If the heartbeat is fresh (within minutes) but `hours_stale` is > 4.0 during weekdays, the EA is frozen (or the broker connection is lost) but still pinging. The Edge Function `fetchPaperBars` will automatically reject this and fall back to MetaAPI, but you **must immediately restart the MT5 EA on the VPS** to restore primary zero-latency execution.

### Step 2 — Verify vps-market-feed Upsert Integrity
If you have just restarted the EA and see a barrage of `HTTP 500` errors in the MT5 Journal ("Failed to push data... duplicate key value violates unique constraint"), this indicates the backend is incorrectly using `.insert()` instead of `.upsert()` for live tick fluctuations on the same timestamp. Ensure `vps-market-feed` is enforcing `ON CONFLICT (symbol, timeframe, ts)` to safely overwrite live unclosed candles.

---

## 3. Trade Execution & PAMM Routing
Verify that approved signals are actually materializing into user trades and correctly interfacing with brokers.

- [ ] **PAMM Execution Router (`agent-trade`):** Match the latest `APPROVED` signals in `trade_opportunities` with records in `user_trades`. Ensure `volume` and `risk_amount` are non-zero.

> [!NOTE]
> **Execution Guardrails Standard:** Any logic within `agent-trade` that returns early to block a trade (such as the Asian Session Kill Zone, Tier Filters, or Drawdown Breakers) **must** actively execute a `supabase.from('trade_opportunities').update({ status: 'REJECTED' })`. Signals should never be left hanging in the `APPROVED` state.

- [ ] **Database Trigger Chain (Orphaned APPROVED):** The `on_signal_execute` PostgreSQL trigger instantly webhooks `agent-trade` the millisecond a signal is marked `APPROVED`. If signals are stuck in `APPROVED` for more than 5 minutes without a corresponding `user_trade`, the database trigger has failed, or the `agent-trade` Edge Function crashed.

```sql
-- Approved signals that have no corresponding user_trade (potential execution gap)
SELECT t.id, t.symbol, t.side, t.status, t.created_at
FROM trade_opportunities t
LEFT JOIN user_trades u ON u.opportunity_id = t.id
WHERE t.status = 'APPROVED'
  AND u.id IS NULL
ORDER BY t.created_at DESC;
```

- [ ] **Signal 20-Period Anticipation Horizon (TTL Monitor):**
  - **30m Intraday Signals (`agent-day`):** Expire after **10 hours (20 bars)** if unexecuted.
  - **1D Swing Signals (`agent-swing`):** Expire after **20 trading days (480 hours)** if unexecuted.
  - Check for signals approaching expiry that have not executed:

```sql
SELECT symbol, side, timeframe, entry_plan_json->>'order_type' AS order_type, created_at,
       ROUND(EXTRACT(EPOCH FROM (NOW() - created_at)) / 3600, 1) AS hours_open,
       CASE 
         WHEN timeframe = '30m' AND EXTRACT(EPOCH FROM (NOW() - created_at)) > 36000 THEN 'EXPIRED_10H_HORIZON'
         WHEN timeframe = '1d' AND EXTRACT(EPOCH FROM (NOW() - created_at)) > 1728000 THEN 'EXPIRED_20D_HORIZON'
         ELSE 'ACTIVE'
       END AS horizon_status
FROM trade_opportunities
WHERE status IN ('APPROVED', 'ACTIVE')
ORDER BY created_at ASC;
```

Any 30m signal with `hours_open > 10` is automatically expired by the 20-period anticipation horizon engine.

- [ ] **Bar-Close Stop Loss & Invalidation Rule:**
  - Invalidation is governed strictly at the confirmed **CLOSE of a candle** (30m for intraday, 1D for swing).
  - Intra-bar wicks are permitted to breathe unless the Catastrophic Emergency Stop ($2.0\times$ ATR behind the Pivot) is breached.
  - Verify that `agent-day` and `agent-swing` revalidation routines evaluate `currentClose <= stopLoss` for Longs and `currentClose >= stopLoss` for Shorts on completed candles.

- [ ] **Master Broker Gateway (MetaAPI):** Check `meta_api_order_id` in `user_trades`. Confirm that orders are correctly syncing with MetaTrader and not returning structural errors (e.g., `SYMBOL_NOT_FOUND` or `INSUFFICIENT_MARGIN`).
- [ ] **Drawdown Breaker & House Money (PHM):** 
  - Check `user_risk_settings`. Ensure no critical master/PAMM accounts have their `high_water_mark_equity` threshold breached by more than their `max_drawdown_pct`.
  - Check `system_settings` for `phm_settings`. Confirm if the master account is currently playing with **House Money**. If active, verify that the escalated risk (e.g. 15%) is correctly overriding standard risk, and that the Drawdown Breaker correctly locks to the PHM Floor to ensure a safe soft-landing if a loss streak occurs.
- [ ] **10% Account Blowout Protection & Contract Multipliers:** Verify if trades are being rejected due to the 10% hard risk cap ($150 on $1,500 base capital). For high-multiplier assets like `XAGUSD` (5000) and `UKOIL` (1000), `agent-day` and `agent-swing` dynamically anchor limit entries to structural discounts so 0.01 lot dollar risk stays strictly below $150.
- [ ] **Trailing Stop Ladder & 20-Bar Stagnation Decay:** Verify `position-manager-poll` (`agent-trade` with `action: "MANAGE_POSITIONS"`) is executing every 30 minutes. Profitable trades should log `BREAK_EVEN` (+0.5R), `LOCK_IN_HALF_R` (+1.0R), `LOCK_IN_1R` (+2.0R), `LOCK_IN_2R` (+3.0R), or `TRAIL_RUNNER`. Positions active for $> 20$ bars in profit with $< +0.5\text{R}$ progress are automatically moved to Breakeven via `20_BAR_THESIS_DECAY_BE`.
- [ ] **Pending Order Garbage Collection:** Verify `position-manager-poll` cancels stale pending limit/stop orders older than their 20-bar horizon (10h intraday / 20 days swing) and purges orphaned broker orders.

---

## ⚠️ 3G. Stale ACTIVE Signals & Broker Pending Order Reconciliations

> [!CAUTION]
> **Incident (2026-08-24):** 12 stale broker limit/stop orders from previous trading sessions (Aug 19–21) remained open on MetaTrader because their corresponding database records were closed or not tracked in the active `user_trades` set. Concurrently, older trade opportunities in `trade_opportunities` remained in `ACTIVE` state without being expired or reconciled with completed trades.

### Step 1 — Check for Stale ACTIVE Signals (> 24h) Without Open Positions
Signals that were generated more than 24 hours ago and never resolved or expired must be marked `EXPIRED` **only if there are no active OPEN trades running on the broker**:

```sql
SELECT t.id, t.symbol, t.side, t.timeframe, t.status, t.created_at,
       ROUND(EXTRACT(EPOCH FROM (NOW() - t.created_at)) / 3600, 1) as hours_active
FROM trade_opportunities t
WHERE t.status = 'ACTIVE'
  AND t.created_at < NOW() - INTERVAL '24 hours'
  AND NOT EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status = 'OPEN'
  )
ORDER BY t.created_at ASC;
```

If rows are returned (and confirmed to have no open positions), run:
```sql
UPDATE trade_opportunities t
SET status = 'EXPIRED'
WHERE t.status = 'ACTIVE'
  AND t.created_at < NOW() - INTERVAL '24 hours'
  AND NOT EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status = 'OPEN'
  );
```

### Step 1b — Reconcile Opportunities whose Trades Have Completed
If all `user_trades` for an opportunity have closed (e.g. `WON`, `LOST`, `CLOSED`), the parent `trade_opportunities` row must be reconciled to reflect `WON`, `LOST`, or `EXPIRED` (per the `trade_opportunities_status_check` constraint):

```sql
-- Reconcile WON opportunities (positive net profit)
UPDATE trade_opportunities t
SET status = 'WON',
    r_multiple = 2.0,
    closed_at = NOW()
WHERE t.status IN ('ACTIVE', 'APPROVED')
  AND EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status = 'WON'
  )
  AND NOT EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status IN ('OPEN', 'PENDING', 'VPS_PENDING', 'VPS_PROCESSING')
  );

-- Reconcile LOST opportunities (negative net profit)
UPDATE trade_opportunities t
SET status = 'LOST',
    r_multiple = -1.0,
    closed_at = NOW()
WHERE t.status IN ('ACTIVE', 'APPROVED')
  AND EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status = 'LOST'
  )
  AND NOT EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status IN ('OPEN', 'PENDING', 'VPS_PENDING', 'VPS_PROCESSING')
  );

-- Reconcile Cancelled / Missed Entry opportunities (no filled trades)
UPDATE trade_opportunities t
SET status = 'EXPIRED',
    r_multiple = 0,
    closed_at = NOW()
WHERE t.status IN ('ACTIVE', 'APPROVED')
  AND EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status = 'CLOSED'
  )
  AND NOT EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status IN ('OPEN', 'PENDING', 'VPS_PENDING', 'VPS_PROCESSING', 'WON', 'LOST')
  );
```

### Step 1c — Reconcile Desynced Closed Trades (status = 'OPEN' with Profit)
If a trade was closed and had `profit_usd` calculated by Position Manager or Exness history sync, but its `status` is desynced as `'OPEN'`, run the following reconciliation:

```sql
-- 1. Identify desynced closed trades
SELECT id, symbol, side, status, profit_usd, close_price, closed_at
FROM user_trades
WHERE status = 'OPEN' AND profit_usd IS NOT NULL;

-- 2. Update status to reflect real outcome (WON / LOST)
UPDATE user_trades
SET status = CASE WHEN profit_usd > 0 THEN 'WON' ELSE 'LOST' END
WHERE status = 'OPEN' AND profit_usd IS NOT NULL;
```

> [!NOTE]
> **Ledger Idempotency Guard:** The `allocate_virtual_pnl()` database trigger verifies whether a ledger transaction with `reference_code = 'TRADE-' || NEW.id` already exists in `ledger_transactions`. If already posted, it skips re-allocation to prevent duplicate wallet balance adjustments and avoid `23505 duplicate key value` constraint violations.

### Step 2 — Reconcile Broker Pending Orders vs user_trades
Cross-reference live pending orders from the broker against open trades in `user_trades`:
- Any broker pending order older than 24 hours whose limit price was never reached must be cancelled via `ORDER_CANCEL`.
- Any broker pending order whose `user_trades` status is already `CLOSED` must be cancelled immediately.
- The `agent-trade` Position Manager (`position-manager-poll`) performs this cleanup autonomously every 30 minutes. Verify the function is deployed and running.

---

- [ ] **AI-Driven Invalidation (Trend Reversals):** Verify that the Position Manager is actively closing positions or cancelling pending orders if an opposing S/A-Tier setup or a C-Tier momentum shift is detected. Check `user_trades` for `error_message` containing `Closed by Position Manager: AI Trend Reversal`.
- [ ] **EOD Scalp Liquidation:** Ensure that all active `30m` timeframe Scalp trades are forcefully liquidated by the Position Manager at exactly 16:00 (4 PM NY time). Check for `error_message` containing `EOD Liquidation`.
- [ ] **Dynamic Correlation Limits:** Review the `ai_risks` field in `trade_opportunities` for `Rejected due to correlation contradiction` or `0.5x Risk Modifier Applied: Heavy Correlation Detected`. Ensure the PAMM router is actively blocking trades that oppose highly correlated existing open positions.
- [ ] **Dynamic ATR Stop Loss Floor:** Check the edge function logs for `agent-trade` for `Widen Stop Loss: Risk... Adjusted to...` to confirm ultra-tight AI-generated stops are being safely widened to at least `1.0x ATR`.
- [ ] **Take Profit Direction Validation:** Check the edge function logs for `agent-trade` for `TP direction mismatch... Corrected to`. Ensure this circuit breaker catches TPs placed on the wrong side of the entry price.
- [ ] **Database & Broker Reconciliation (Ghost Trades & Syncing):** Ensure that `exness-history-sync-poll` is successfully running every 15 minutes. Query `user_trades` for `status = 'OPEN'` and cross-reference with MetaAPI. If a trade is closed on the broker but stuck as `OPEN` in the database, the sync engine is failing, preventing `portfolio_capital` from updating with the realized profit/loss.

---

## ⚠️ 3E. Trade Execution — Premature Approval Race Condition (Missing user_trades)

> [!CAUTION]
> **Incident (2026-08-24):** An S-Tier `BTCUSD` signal generated via fundamental news confluence was marked `APPROVED` in `trade_opportunities`, but no corresponding `user_trades` were ever created. `agent-swing` had prematurely executed `update({ status: 'APPROVED' })` upon finding sentiment alignment, prior to calculating entry/SL/TP levels. When the full setup was saved later, `agent-trade`'s duplicate protection filter (`old_record.status === 'APPROVED'`) silently discarded the final trade plan.

### Step 1 — Check for Orphaned Approved Signals
Run this query to detect approved opportunities missing execution:

```sql
SELECT t.id, t.symbol, t.side, t.status, t.confidence, t.created_at
FROM trade_opportunities t
LEFT JOIN user_trades u ON u.opportunity_id = t.id
WHERE t.status = 'APPROVED'
  AND u.id IS NULL
ORDER BY t.created_at DESC;
```

- ❌ **FAILED:** If any opportunity has been in `APPROVED` for > 5 minutes without a matching `user_trades` entry, investigate a premature `APPROVED` status transition in the generating agent. Agents must maintain `status = 'PUBLISHED'` during evaluation and execute a single atomic transition to `APPROVED` only when the complete trade plan is constructed.

---

## ⚠️ 3H. Stale Unfilled Pending Orders (> 48h) & VPS History Reconciliation

> [!CAUTION]
> **Incident (2026-08-27):** A pending limit/stop order (`db36b400-2c85-4ad4-997b-e27f3962241c` on `XAUUSD`) was submitted but never filled. Because `open_price` remained `NULL` and `isVpsAlive` was true, the Position Manager's reverse-sync bypassed MetaAPI position 404 checks and created mock positions, keeping the unfilled trade lingering in `status = 'OPEN'` for > 74 hours. Additionally, `vps-history` referenced deprecated schema column names (`realized_pnl`, `close_reason`) instead of the canonical `profit_usd` and `error_message`.

### Step 1 — Check for Stale Unfilled Pending Orders (> 48h)

Run this query to find any unfilled orders that never triggered:

```sql
SELECT u.id, u.opportunity_id, u.symbol, u.side, u.status, u.open_price, u.meta_api_order_id, u.created_at,
       ROUND(EXTRACT(EPOCH FROM (NOW() - u.created_at)) / 3600, 1) AS hours_old
FROM user_trades u
WHERE u.status IN ('OPEN', 'PENDING', 'VPS_PENDING')
  AND u.open_price IS NULL
  AND u.created_at < NOW() - INTERVAL '48 hours'
ORDER BY u.created_at ASC;
```

### Step 2 — Reconcile Stale Unfilled Orders & Expire Parent Opportunities

```sql
-- 1. Close the stale unfilled trade
UPDATE user_trades
SET status = 'CLOSED',
    error_message = 'Order cancelled (Stale unfilled pending order > 48h)',
    closed_at = NOW()
WHERE status IN ('OPEN', 'PENDING', 'VPS_PENDING')
  AND open_price IS NULL
  AND created_at < NOW() - INTERVAL '48 hours';

-- 2. Expire parent trade opportunities that have no remaining open trades
UPDATE trade_opportunities t
SET status = 'EXPIRED',
    r_multiple = 0,
    closed_at = NOW()
WHERE t.status IN ('ACTIVE', 'APPROVED')
  AND NOT EXISTS (
    SELECT 1 FROM user_trades u
    WHERE u.opportunity_id = t.id AND u.status IN ('OPEN', 'PENDING', 'VPS_PENDING', 'VPS_PROCESSING')
  );
```

### Step 3 — VPS History Callback Schema Standard

The `/functions/v1/vps-history` Edge Function endpoint receives deal closure notifications directly from `RaineInvestEA.mq5`. Ensure payloads update:
- `user_trades.profit_usd` (numeric profit in USD, calculated from volume ratio)
- `user_trades.close_price` and `user_trades.closed_at`
- `user_trades.status = 'WON'` (if profit > 0) or `'LOST'`
- `user_risk_settings.portfolio_capital` (incremented by profit/loss) and `high_water_mark_equity`
- `trade_opportunities` parent status reconciliation (WON / LOST / CLOSED)

---

## ⚠️ 3I. PAMM Router — Volume Allocation Skip & Orphaned APPROVED Guard

> [!CAUTION]
> **Incident (2026-09-01):** When all user allocations evaluated to `0.00` lots (due to Circuit Breakers, Daily Drawdown Limits, or 10% Blowout Protection caps), `agent-trade` logged a skip note in `ai_summary` and returned HTTP 200, but failed to update `status: 'REJECTED'`. This left opportunities lingering in `status = 'APPROVED'` indefinitely with 0 `user_trades` legs.

### Standard Rule:
Any early exit in `agent-trade` that blocks trade execution must explicitly set:
```typescript
await supabase.from("trade_opportunities").update({
  status: "REJECTED",
  ai_summary: signal.ai_summary + "\n\n[Execution Desk] " + rejectReason,
  ai_risks: rejectReason,
  closed_at: new Date().toISOString(),
}).eq("id", signal.id);
```
Never leave an unexecuted signal in `APPROVED`.

---

## ⚠️ 3J. VPS History Callback — External / Manual Deal Handling (HTTP 404 Resolution)

> [!WARNING]
> **Incident (2026-09-01):** When manual MT5 trades or external EA scalps closed on the broker, the VPS EA dispatched a deal closure callback to `GET /functions/v1/vps-history?ticket=...`. Because these deals originated outside `user_trades`, the query returned `HTTP 404 Not Found` ("Trade not found"), generating error log noise.

### Standard Rule:
In `/functions/v1/vps-history`, when a ticket is not found in `user_trades`:
- Do **not** return HTTP 404.
- Return HTTP 200 with `{ ok: true, status: "EXTERNAL_SKIPPED", message: "Trade ticket not mapped in user_trades" }`.
- Total broker balance and equity changes from manual/external trades are automatically reconciled into `user_risk_settings` every 15 minutes by `exness-history-sync`.

---

## ⚠️ 3K. MT5 Broker Symbol Alias Resolution & Invalid Request Guard (Error 10013)

> [!CAUTION]
> **Incident (2026-09-02):** Signals generated for `SPX500` and `NAS100` failed on MT5 with `TRADE_RETCODE_INVALID_REQUEST (Code: 10013)` because the broker (Exness) names these assets `US500` and `USTEC` rather than `SPX500` and `NAS100`. The EA attempted `SymbolSelect("SPX500")` which returned `false`, and `OrderSend()` failed with retcode 10013.

### Canonical to Broker Symbol Mapping Table:

| Canonical Cloud Symbol | Exness MT5 Symbol Name | Alternative Candidate Suffixes |
|---|---|---|
| `SPX500` | `US500` | `US500m`, `US500_m`, `SPX500m`, `US500.pro` |
| `NAS100` | `USTEC` | `USTECm`, `USTEC_m`, `NAS100m`, `USTEC.pro` |
| `GER30` / `GER40` | `DE30` | `DE30m`, `DE30_m`, `GER30m`, `DE30.pro` |
| `US30` | `US30` | `US30m`, `US30_m`, `DJ30`, `WS30`, `US30.pro` |
| `JP225` | `JP225` | `JP225m`, `NIKKEI`, `JPN225`, `JP225.pro` |
| `UKOIL` | `UKOIL` | `UKOILm`, `UKOIL_m`, `BRENT`, `UKOIL.pro` |
| `USOIL` | `USOIL` | `USOILm`, `USOIL_m`, `WTI`, `USOIL.pro` |

### Architectural Standard:
1. **`vps-poll` Outbound Translation:** `vps-poll` maps canonical symbols (`SPX500` -> `US500`, `NAS100` -> `USTEC`, `GER30` -> `DE30`) when generating execution CSV lines.
2. **`RaineInvestEA.mq5` Multi-Candidate Alias Resolver:** In `RaineInvestEA.mq5`, `ResolveBrokerSymbol()` iterates through candidate broker aliases and activates the symbol via `SymbolSelect(candidate, true)` before sending orders or streaming candle bars.
3. **`RaineInvestEA.mq5` Market Data Tracking:** `TrackedSymbols` array includes all active broker names (`US500`, `USTEC`, `DE30`, `US30`, `JP225`, `USOIL`) with dynamically initialized `lastBarTimes`.
4. **`agent-sre` Automated Telemetry:** `agent-sre` Probe 4F classifies `Code:10013` as an unmapped symbol alias issue, dispatches actionable Telegram alerts, and auto-heals parent opportunities to `REJECTED`.

---

## ⚠️ 3L. VPS Callback — Unmapped Trade ID & maybeSingle() Query Resiliency

> [!WARNING]
> **Incident (2026-09-03):** When the MT5 VPS EA sent order fill callbacks to `/functions/v1/vps-callback` for tickets that were external, cancelled, or unmapped, `supabase.from("user_trades").select(...).single()` threw PostgreSQL error `PGRST116 (0 rows)`, resulting in `HTTP 500 Internal Server Error` and causing the EA to retry repeatedly.

### Standard Rule:
In `/functions/v1/vps-callback`:
1. Always use `.maybeSingle()` instead of `.single()` when querying `user_trades` and `trade_opportunities` by ID.
2. If `tradeData` is `null` (unmapped or external trade), do NOT throw an error; return HTTP 200 `OK` (or `SKIPPED`) so the EA acknowledges completion and does not flood server logs with repeated retries.

---

## ⚠️ 3M. Chandelier ATR Trailing Stop Ladder & Stepped Profit Floors for RUNNER Legs

> [!TIP]
> **Standard:** For `RUNNER` legs on S-Tier and A-Tier setups, `agent-trade`'s Position Manager (`position-manager-poll`) enforces a dual-engine trailing ladder:
> 1. **Stepped Guaranteed Profit Floors:**
>    - At $+1.5\text{R}$ progress: Lock in $+0.75\text{R}$ minimum profit.
>    - At $+2.0\text{R}$ progress: Lock in $+1.25\text{R}$ minimum profit.
>    - At $+3.0\text{R}$ progress: Lock in $+2.0\text{R}$ minimum profit.
> 2. **Chandelier ATR Dynamic Trail:** Stop loss trails $2.0\times\text{ ATR}$ behind current price, selecting the higher/more favorable level between the stepped floor and the ATR trail. This protects realized profits while giving runners full leeway to capture 200+ pip mega-trends.

---

## ⚠️ 3N. Edge Function Query Safety & Zero-Row Exception Resiliency (.maybeSingle())

> [!CAUTION]
> **Standard:** In Supabase JavaScript/TypeScript Edge Functions, `.single()` strictly throws an unhandled exception (`PGRST116: The result contains 0 rows`) whenever a query matches zero rows or more than one row. In background crons and webhook handlers (e.g. `exness-history-sync`, `vps-history`, `agent-trade`, `telegram-broadcast`), throwing this exception aborts the entire execution loop, preventing subsequent trades or position updates from running.

### Standard Rule:
1. **Always use `.maybeSingle()`:** Replace all instances of `.single()` with `.maybeSingle()` across background cron jobs, webhook handlers, and position managers.
2. **Explicit Null Checks:** Check `if (!data) return;` or handle the empty state gracefully without throwing unhandled exceptions.
3. **Dynamic Master Account Queries:** Query `user_risk_settings` using `.eq("is_master_account", true).maybeSingle()` instead of hardcoded user UUIDs to guarantee portability across environments.

---

## ⚠️ 3O. Index CFD Minimum Lot & Granular Volume Step Safeguards

> [!WARNING]
> **Incident (2026-09-04):** `agent-trade` clamped minimum order volume for `NAS100`, `US30`, `SPX500`, and `GER30` to `0.10` lots. On standard broker accounts with ~$1,100 balance, a 0.10 lot position with normal ATR stops calculated to a 3.5%–4.2% capital risk, exceeding the user's 3.0% max risk threshold and causing valid index signals to be dropped.

### Standard Rule:
1. `minVolumes` in `agent-trade` should be configured to `0.01` for indices (`NAS100`, `US30`, `SPX500`, `GER30`, `JP225`) whenever the broker supports 0.01 lot micro-CFDs.
2. If calculated lot size falls between `0.01` and `0.10`, the execution engine allocates the trade at the smallest valid increment rather than rejecting it outright.

---

## ⚠️ 3P. Broker Execution Diagnostic — Close-Only Restrictions (Code 10044) & Stock CFD Symbol Aliases

> [!CAUTION]
> **Incident (2026-09-04):** On US Equities (`NVDA`, `AAPL`, `AMZN`) triggered by `agent-swing-stocks-daily`, orders failed on MT5 with `TRADE_RETCODE_CLOSE_ONLY (Code: 10044)` because the raw ticker symbols (`NVDA`, `AAPL`, `AMZN`) on Exness Standard/Pro accounts were in close-only mode (`SYMBOL_TRADE_MODE_CLOSEONLY`), while the fully tradable instruments require account-specific suffix aliases (`NVDA_m`, `NVDAm`, `NVDA.pro`, `AAPL_m`). Additionally, price and stop formatting defaulted to 5 decimal places instead of 2 decimals for stocks, causing `TRADE_RETCODE_INVALID_STOPS (Code: 10016)`.

### Standard Rule:
1. **Tradable Mode Verification (`SYMBOL_TRADE_MODE_FULL`):** In `RaineInvestEA.mq5`, `ResolveBrokerSymbol()` and `IsSymbolTradable()` verify that `SymbolInfoInteger(sym, SYMBOL_TRADE_MODE)` is not `SYMBOL_TRADE_MODE_CLOSEONLY` (3) or `SYMBOL_TRADE_MODE_DISABLED` (0). If a symbol is close-only, the resolver automatically iterates candidate suffixes (`_m`, `m`, `.pro`, `.c`, `.ecn`) to find the fully tradable contract.
2. **Stock CFD Precision (2 Decimals):** `vps-poll` formats US Equities (`NVDA`, `AAPL`, `AMZN`, `TSLA`, `MSFT`, `META`, `GOOGL`) to 2 decimal places, and `JP225` to 1 decimal place.
3. **Execution Guard Minimum Distances:** In `agent-trade`, explicit `minDistances` ($1.50–$3.00) and `spreadBuffers` ($0.15–$0.35) are enforced on US Equities and `JP225` (150pt min distance, 15pt buffer) to prevent orders from being placed within broker freeze/spread levels.
4. **`agent-sre` Automated Telemetry:** `agent-sre` Probe 4F explicitly recognizes `Code:10044`, auto-reconciles parent opportunities to `REJECTED`, and alerts administrators to verify broker symbol suffixes.

---

## ⚠️ 3Q. Trade Open Price Sync & MQL5 EA Callback Verification

> [!CAUTION]
> **Incident (2026-09-06):** When `RaineInvestEA.mq5` placed market and limit orders, the execution callback to `/functions/v1/vps-callback` omitted the `&price=` parameter, causing `user_trades.open_price` to remain `NULL`. `agent-risk.ts` assumed `open_price === null` indicated an unfilled pending order, prematurely cancelling live open positions after 2 hours with `error_message = 'Superseded by fresh AI signal'`. Additionally, `agent-trade`'s Position Manager attempted to update a non-existent `stop_loss` column on `user_trades`.

### Standard Rule:
1. **EA Callback Open Price:** `RaineInvestEA.mq5` must always pass `&price=` with the fill price (`result.price` or `request.price`) when notifying `/functions/v1/vps-callback`.
2. **Live Trade Protection in Risk Engine:** `agent-risk.ts` must never supersede or cancel trades with `status = 'OPEN'` and a valid `meta_api_order_id`, even if `open_price` is initially delayed.
3. **Database Schema Compliance:** Stop losses are strictly stored in `trade_opportunities.stop_plan_json`. Never attempt to update `stop_loss` directly on `user_trades`.
4. **Crypto Asset Lot Caps:** `ETHUSD` must be explicitly capped in `agent-trade`'s `assetLotCaps` (`ETHUSD: 0.04`) to prevent margin exhaustion (`Code:10019`) on small-balance PAMM accounts.

---

## ⚠️ 3R. Desynced Trade Opportunity Status Auto-Healing (EXPIRED/REJECTED with Live OPEN Trades)

> [!CAUTION]
> **Incident (2026-09-06):** Opportunity `73f85455-3651-4b66-be67-5bd62b7ed085` (`ETHUSD` Long) was prematurely marked `EXPIRED` by `resolve-outcomes` after 20 bars, even though 2 live MT5 broker trades (SWING and RUNNER legs) were actively `OPEN` on Exness MT5 Master. Because the parent opportunity was marked `EXPIRED`, the trade was desynced from active tracking.

### Standard Rule:
1. **Simulation Guard in resolve-outcomes:** `resolve-outcomes` must always check `user_trades` for active `OPEN`, `PENDING`, or `VPS_PENDING` positions before evaluating simulated 20-bar horizon expiration. If live trades exist, simulated expiration is skipped.
2. **Autonomous SRE Probe 4H Healing:** Hourly watchdog `agent-sre` automatically scans for any opportunity in status `EXPIRED`, `REJECTED`, or `CLOSED` that has live `OPEN` positions in `user_trades`, immediately auto-healing the parent status back to `ACTIVE` with `closed_at = NULL`.
3. **Database Reconciliation Query:**
   ```sql
   UPDATE trade_opportunities t
   SET status = 'ACTIVE', closed_at = NULL
   WHERE t.status IN ('EXPIRED', 'REJECTED', 'CLOSED', 'CANCELLED')
     AND EXISTS (
       SELECT 1 FROM user_trades u
       WHERE u.opportunity_id = t.id
         AND u.status IN ('OPEN', 'PENDING', 'VPS_PENDING', 'VPS_PROCESSING')
     );
   ```

---

## ⚠️ 3S. Adaptive Limit Order Inversion Conversion & Multi-Leg TP/SL Direction Validation (Error 10016 Prevention)

> [!CAUTION]
> **Incident (2026-09-04):** On US Equities open (13:30 UTC), limit orders for `AMZN`, `AAPL`, and `NVDA` failed on MT5 with `Code:10016 (Invalid Stops / Price)` because the suggested `BUY LIMIT` price was equal to or higher than the current market ask price. MT5 forbids limit orders that cross current price.

### Standard Rule:
1. **Adaptive Limit Inversion Solver:** In `agent-trade/index.ts` and `vps-poll/index.ts`:
   - If `order_type === "BUY LIMIT"` and `entry_price >= current_market_ask`, auto-convert order type to `ORDER_TYPE_BUY` (`BUY MARKET`).
   - If `order_type === "SELL LIMIT"` and `entry_price <= current_market_bid`, auto-convert order type to `ORDER_TYPE_SELL` (`SELL MARKET`).
2. **Unconditional Take Profit & Stop Loss Direction Validation:**
   - For `LONG` positions: `TP > entryPrice` and `SL < entryPrice` must strictly hold.
   - For `SHORT` positions: `TP < entryPrice` and `SL > entryPrice` must strictly hold.
   - In `vps-poll/index.ts`, if TP or SL direction is violated or equals entry price, automatically clamp:
     `safeTp = Number((safeEntry + (effRisk * 1.75)).toFixed(decimals))` (LONG)
     `safeTp = Number((safeEntry - (effRisk * 1.75)).toFixed(decimals))` (SHORT)
3. **US Equities Open Buffer:** US Equities signals are restricted to 13:35 UTC – 19:55 UTC to avoid opening crossed auction volatility.

---

## ⚠️ 3T. Pre-Flight Spread Guard Rejections & Strict Technical Indicator Property Typing

> [!CAUTION]
> **Incident (2026-09-07):** During Asian session and market rollover, multiple Gold (`XAUUSD`) execution requests failed with `SPREAD_TOO_WIDE:90.0` because live broker spread exceeded allowable execution limits ($0.45 / 45 points). Additionally, in `agent-day`, proximity checks referenced `snapshot.pivot_s1` and `snapshot.pivot_r1` directly instead of the typed `LogicContext` array fields (`snapshot.htf_support?.[0]`, `snapshot.htf_resistance?.[0]`), causing Deno TypeScript compilation failures (`TS2339`).

### Standard Rule:
1. **Pre-Flight Spread Limit Guard:** In `agent-trade/index.ts`, orders are rejected prior to broker transmission if the live spread exceeds symbol-specific thresholds (e.g., `XAUUSD: 45` points, `EURUSD: 20` points). When rejected, `user_trades` records `status = 'FAILED'` with `error_message = 'SPREAD_TOO_WIDE:<current_spread>'`.
2. **`agent-sre` Automated Telemetry Recognition:** `agent-sre` Probe 4F explicitly parses `SPREAD_TOO_WIDE:<spread>`, formats a descriptive incident notice in telemetry alerts, and auto-reconciles the parent opportunity to `REJECTED`.
3. **Strict Indicator Property Typing:** In `packages/strategy/indicators.ts`, the `LogicContext` interface defines pivot points as:
   - `htf_pivot?: number;` (HTF Daily/4H pivot point)
   - `htf_support?: number[];` (Array of HTF support levels, `[0]` = S1, `[1]` = S2)
   - `htf_resistance?: number[];` (Array of HTF resistance levels, `[0]` = R1, `[1]` = R2)
---

## ⚠️ 3U. Institutional Execution Best Practices & Algorithmic Filters

> [!IMPORTANT]
> **Audit & Institutional Alignment (2026-09-08):** To maximize quantitative expectancy, eliminate mid-range chop whipsaws, prevent premature weekend-defense closures on multi-day swing setups, and enforce floor pivot order flow mechanics, the autonomous trading agents enforce 4 institutional best practices:

### 1. Range-Extreme Value Area Filter (Auction Market Theory / Market Profile)
- **Problem:** In sideways or consolidating regimes (`trend_alignment = 'CHOP'`), the Point of Control (POC) / Value Area Midline represents fair value agreement with near-zero directional edge (50/50 chop).
- **Rule:** In `agent-day/index.ts`, when `snapshot.trend_alignment === 'CHOP'`, evaluate relative Value Area position `(current_price - val_price) / (vah_price - val_price)`. If price is in the dead middle (30% to 70% of Value Area) without a confirmed boundary candlestick rejection, Asian session liquidity sweep, or structural S/R flip, reject candidate pre-AI with `REJECTED_BY_DETERMINISTIC_FILTER: Mid-Range Balance`.

### 2. Late-Week Swing Entry Gate (Institutional Holding Horizon Governance)
- **Problem:** Swing trades (1D timeframe) require 3 to 10 trading days runway to mature. Initiating non-crypto swing setups on Thursday afternoon or Friday gives them <8h before Friday 20:30 UTC `weekend-defense` cuts unestablished positions, creating recurring -0.1R frictional drag.
- **Rule:** In `agent-swing/index.ts`, if `!isManual` and the asset is not 24/7 crypto (`!isCrypto(symbol)`), halt origination when `(UTC Day == 4 && UTC Hour >= 16) || UTC Day == 5` with `REJECTED_BY_WEEKEND_PROXIMITY_GATE: Late-Week Swing Freeze`. 24/7 Crypto assets (`BTCUSD`, `ETHUSD`) remain fully active through the weekend.

### 3. Intraday Pivot Session Alignment Guard (Floor Trader Pivot Order Flow)
- **Problem:** Below the Daily Central Pivot (`snapshot.htf_pivot`), aggregate intraday auction flow is structurally seller-controlled. Fading upward into the pivot without structural support confluence frequently runs into institutional overhead supply.
- **Rule:** In `agent-day/index.ts` Layer B Cognitive Guard:
  - Longs below Daily Pivot (>0.15% below) require structural S1/S2 extreme support (`htf_support[0]`), an Asian low sweep (`SWEPT_LOW`), a confirmed bullish S/R flip, or oversold RSI (≤30).
  - Shorts above Daily Pivot (>0.15% above) require structural R1/R2 extreme resistance (`htf_resistance[0]`), an Asian high sweep (`SWEPT_HIGH`), a confirmed bearish S/R flip, or overbought RSI (≥70).
  - Violations are rejected at Layer B with `Sub-Pivot Long Trap` or `Super-Pivot Short Trap`.

### 4. Dynamic TP1 Momentum Scaling (Wilder's ADX Regime)
- **Problem:** In explosive trend expansions ($ADX \ge 30$), scaling out 50% of the position at fixed 1.0R cuts winning momentum moves prematurely.
- **Rule:** When `snapshot.adx_14 >= 30`:
  - `agent-day` expands TP1 target ratio from 50% to 65% of structural span (~1.35R–1.50R).
  - `agent-swing` scales `tp1Multiplier` from 1.0R to 1.35R.
  - `calculateInstitutionalTradingCentralLevels` adapts TP1 factor to 60% for `isHighMomentum`.

### 5. Pre-AI Cross-Asset Correlation Lock & Alignment
- **Problem:** When an agent opens an active position in an asset class (e.g. `GER30 SHORT`), sibling agents on correlated assets (`NAS100`, `SPX500`, `US30`) frequently generate contradictory `LONG` signals, wasting LLM tokens and failing at the execution desk.
- **Rule:** In `agent-day` and `agent-swing`, pre-AI checks query open trades across canonical correlation groups (`["XAUUSD", "XAGUSD"]`, `["US30", "NAS100", "SPX500", "GER30", "JP225"]`, `["EURUSD", "GBPUSD"]`, `["UKOIL", "USOIL"]`). Contradictory opposing signals are rejected in Layer B with `Rejected by Execution Desk: Contradictory signal against open highly correlated position`.

### 6. Dynamic Limit Fill Urgency Factor (Market Microstructure Slippage Control)
- **Problem:** High-conviction momentum setups ($ADX \ge 25$, volume surges) that calculate pullback limit orders too deep ($0.25\times\text{ ATR}$) frequently expire unfilled while the predicted move runs away.
- **Rule:** In `calculateInstitutionalTradingCentralLevels`, when `isHighMomentum` is active, the entry offset is tightened dynamically to $0.04\times\text{ ATR}$ to ensure aggressive fill urgency while preserving $\ge 1:1.75$ R:R.

### 7. Rollover Liquidity & Spread Protection Gate
- **Problem:** Daily interbank settlement rollover (21:00 UTC to 22:15 UTC) causes broker spreads on Gold, Energy, and Forex to widen 3x–5x, causing signals to fail at MT5 transmission (`SPREAD_TOO_WIDE:90.0`).
- **Rule:** In `agent-swing/index.ts`, non-crypto asset evaluation is bypassed between 21:00 UTC and 22:15 UTC with `REJECTED_BY_ROLLOVER_SPREAD_GATE`. 24/7 Crypto assets remain fully active.

### 8. Higher Timeframe Directional Hierarchy (Hive Mind)
- **Problem:** Intraday agents operating in isolation may fight dominant multi-day institutional flow established by the 1D swing desk.
- **Rule:** In `agent-day/index.ts`, the agent dynamically queries active 1D swing opportunities and injects `[HIVE-MIND 1D MACRO DIRECTIVE]` into `fundamental_context`, forcing intraday tactical execution to align with top-down macro bias.

### 9. Late-Session Intraday Liquidity Cutoff (18:30–22:00 UTC Intraday Freeze)
- **Problem:** Between 18:30 UTC and 22:00 UTC, US market depth thins and interbank spreads widen heading into the daily settlement rollover. Intraday 30m breakouts initiated in this window suffer high false-breakout rates and unrecoverable spread drag.
- **Rule:** In `agent-day/index.ts`, non-crypto assets are automatically bypassed between 18:30 UTC and 22:00 UTC (`currentUtcTime >= 18.5 && currentUtcTime < 22.0`) with `REJECTED_BY_SESSION_GATE: Late-Session Liquidity Cutoff`. 24/7 Crypto assets (`BTCUSD`, `ETHUSD`) remain fully active.

### 10. Dual Indicator Divergence Conflict Veto (Oscillator Momentum Exhaustion Guard)
- **Problem:** When both RSI and MACD display conflicting divergence opposing the candidate trade direction (e.g., Bearish RSI + Bearish MACD divergence on a Long setup), entering into exhaustion leads to poor asymmetric expectancy.
- **Rule:** In `agent-day/index.ts` and `agent-swing/index.ts`, if both `rsi_divergence` and `macd_divergence` conflict with the proposed trade side, the candidate is vetoed at Layer B unless supported by a confirmed S/R flip (`holding_confirmed`) and a structural reversal candlestick pattern (`HAMMER`, `ENGULFING`, `PINBAR`).

### 11. NY Open Opening Cross Market-to-Limit Order Protection (13:30–14:45 UTC)
- **Problem:** During the opening cross (13:30–14:45 UTC), market orders experience severe spread expansion, price spikes, and slippage.
- **Rule:** In `agent-day/index.ts`, any opportunity generated during 13:30–14:45 UTC is automatically converted from an instant market order to a structural pullback limit order (`BUY LIMIT`/`SELL LIMIT`) offset by $0.04\times\text{ ATR}$ from market price, ensuring controlled execution fills.

### 12. Pre-AI Asian Session Non-Asian FX Routing (Zero-Token Governance)
- **Problem:** European and US FX pairs (`EURUSD`, `GBPUSD`, `USDCAD`, `USDCHF`, `EURGBP`) experience thinned market depth, wider spreads, and rangebound chop during the Tokyo/Asian session (22:00–06:00 UTC). Evaluating these pairs every 30 minutes burns LLM tokens and creates repetitive execution desk rejections.
- **Rule:** In `agent-day/index.ts`, non-Asian FX pairs are bypassed pre-AI between 22:00 UTC and 06:00 UTC with `REJECTED_BY_SESSION_GATE: Asian Session Kill Zone`. Asian/Pacific pairs (`USDJPY`, `GBPJPY`, `EURJPY`, `AUDUSD`, `NZDUSD`, `JP225`) and 24/7 Crypto (`BTCUSD`, `ETHUSD`) remain fully active.

### 13. Relative Volume (RVOL) Expansion & Structural Geometry Hurdle Gate
- **Problem:** Breakouts or pullbacks initiated during anemic volume ($RVOL < 0.65\times$) frequently result in false breakouts and liquidity traps. Similarly, setups initiated directly into an immediate opposing Daily Central Pivot ($< 0.75\times\text{ ATR}$) lack structural headroom.
- **Rule:** In `agent-day/index.ts` Layer A:
  - Candidates with `volume_ratio < 0.65` and `volume_regime === 'ANEMIC'` are discarded pre-AI unless supported by an active liquidity sweep or confirmed S/R flip.
  - Candidates where distance to the opposing Daily Pivot is $< 0.75\times\text{ ATR}$ are discarded pre-AI with `REJECTED_BY_DETERMINISTIC_FILTER: Structural headroom suffocated by Central Pivot`.

### 14. Institutional Session Open Liquidity Multiplier (+5 Confidence Bonus)
- **Problem:** Signal conviction should dynamically reflect global interbank liquidity cycles where volume and trend follow-through peak.
- **Rule:** In `agent-day/index.ts` and `agent-swing/index.ts`, setups triggered during the London Open (06:30–09:30 UTC) or NY Open (12:30–15:30 UTC) receive an automatic `+5` confidence bonus to prioritize prime liquidity windows.

### 15. Early Breakeven Protection at $+0.50\text{R}$ or Target 1 Touch ($+0.05\text{R}$ Buffer)
- **Problem:** Allowing trades that hit Target 1 or gain $+0.50\text{R}$ to reverse completely into a -1.0R loss introduces severe asymmetric drag.
- **Rule:** In `agent-trade/index.ts` (`MANAGE_POSITIONS`), when an active position (`SWING`, `RUNNER`, or `QUICK_EXIT`) gains $\ge +0.50\text{R}$ or price touches/surpasses Target 1, automatically advance Stop Loss to Breakeven $+0.05\text{R}$ (`entryPrice ± (riskDist * 0.05)`) to lock in a risk-free trade and cover broker spreads/commissions.

### 16. Strict Target 1 Geometric Floor Normalization ($|TP1 - \text{Entry}| \ge \max(0.80\text{R}, 0.80\times\text{ ATR})$)
- **Problem:** Disproportionately narrow TP1 targets ($<0.5\text{R}$, such as the 0.16R TP1 on JP225) fail to capture meaningful asymmetric payoff.
- **Rule:** In `agent-swing/index.ts`, enforce that $|TP1 - \text{Entry}|$ must be $\ge \max(0.80\text{R}, 0.80\times\text{ ATR})$. If the LLM generates a TP1 within this minimum threshold, automatically sanitize TP1 to `entry ± minTargetDistance`.

### 17. Swing Index CFD Market-to-Limit Pullback Converter ($0.04\times\text{ ATR}$)
- **Problem:** Executing market orders on daily swing index CFDs (`US30`, `NAS100`, `SPX500`, `GER30`, `JP225`) during low-momentum consolidation ($ADX < 30$) frequently buys/sells range ceilings/floors.
- **Rule:** In `agent-swing/index.ts`, market orders on Index CFDs with $ADX < 30$ are automatically converted to structural pullback limit orders (`BUY LIMIT` / `SELL LIMIT`) offset by $0.04\times\text{ ATR}$ from market price.

### 18. Nikkei 225 (`JP225`) USDJPY & Yen Macro Sentiment Inheritance
- **Problem:** Japanese equities are heavily exporter-weighted and structurally tethered to the Yen carry trade. Initiating `JP225 LONG` during aggressive Yen appreciation (sharp `USDJPY` drop) leads to high failure rates.
- **Rule:** In `agent-swing/index.ts`, `JP225` evaluation queries active `USDJPY` macro sentiment from `market_context`. If USDJPY has active `BEARISH` sentiment (Yen surging), a `-25` confidence penalty is applied to `JP225 LONG` setups.

### 19. Ground-Truth Master Broker Balance Auto-Sync & Deposit Normalization
- **Problem:** External deposits, withdrawals, or broker balance adjustments on MT5 occur outside closed trade events, causing the internal virtual ledger (`portfolio_capital`) to desync from true broker cash until manually updated or triggering false daily drawdown alerts on new deposits.
- **Rule:** In `vps-poll/index.ts` and `exness-history-sync/index.ts`:
  - When the MT5 EA or MetaAPI reports live cash balance for Master accounts (`is_master_account = true`), any discrepancy $\ge \$0.01$ automatically reconciles `user_risk_settings.portfolio_capital`.
  - When capital increases due to a deposit, `daily_starting_equity` is automatically stepped up (`Math.max(daily_starting_equity, newBalance)`) to prevent false daily drawdown circuit breaker alarms, and `high_water_mark_equity` is updated.
  - Live `free_margin` is dynamically updated in `system_settings.treasury_status` with `is_solvent: true`.
  - Material adjustments ($\ge \$1.00$) record `BROKER_BALANCE_AUTO_SYNC` in `audit_log`.

---

## ⚠️ 3V. Pre-Flight Margin Level & Free Margin Buffer Diagnostics (`MARGIN_LEVEL_BELOW_300` / `INSUFFICIENT_FREE_MARGIN_BUFFER`)

> [!CAUTION]
> **Incident (2026-09-08):** Multiple stock and commodity trades failed with `MARGIN_LEVEL_BELOW_300` because total margin requirements exceeded account safety thresholds. In `RaineInvestEA.mq5`, two pre-flight margin guardrails protect against broker stop-outs:
> 1. `ACCOUNT_MARGIN_LEVEL < 300.0%`: Execution blocked with `MARGIN_LEVEL_BELOW_300`.
> 2. `requiredMargin > freeMargin * 0.50`: Execution blocked with `INSUFFICIENT_FREE_MARGIN_BUFFER`.

### Verification Steps:
1. **Query Failed Trades:**
   ```sql
   SELECT id, symbol, side, volume, error_message, created_at
   FROM user_trades
   WHERE status = 'FAILED'
     AND (error_message ILIKE '%MARGIN%' OR error_message ILIKE '%10019%')
     AND created_at > NOW() - INTERVAL '7 days'
   ORDER BY created_at DESC;
   ```
2. **Auto-Reconciliation:** Verify that `agent-sre` Probe 4F auto-reconciles parent `trade_opportunities` to `status = 'REJECTED'` with reason `Broker Execution Failed: Pre-Flight Margin Level Guard`.
3. **Margin Settings Check:** Verify `user_risk_settings` has healthy `portfolio_capital` and `assetLotCaps` enforce strict limits (`0.02` for stocks, `0.01` for commodities, `0.05` for indices).

---

## ⚠️ 3W. Institutional Breakeven Engine & Risk-Free Trade Management

> [!CAUTION]
> **Incident (2026-09-09 & 2026-09-10):**
> 1. **Premature Bot Market Dump (2026-09-09):** Two live `GBPUSD` Buy trades (Tickets `602051718` & `602051723`) were artificially closed at `20:00:35 UTC` (4:00 PM NY close) at a loss (-$9.00, -$2.96) by `agent-trade`'s scheduled EOD scalp liquidation rule. The market was at `1.35454`, which was **18.4 pips above the Stop Loss** (`1.35270`). The 24-hour forex trade was dumped at the bottom simply because it was 4 PM in New York.
> 2. **Structural Stop Out vs Hope Trading (2026-09-10):** An intraday `EURUSD` Buy trade (Tickets `602539052` & `602539039`) reached a peak of only $+3.6$ pips ($+0.17\text{R}$, missing TP1 by 0.3 pips) before trending down 21 pips over 5.5 hours into its structural Stop Loss (`1.16170`). In quantitative trading, attempting to hold losing positions indefinitely until they "come back to break even" is known as the **Breakeven Fallacy** (or Martingale hope trading), which guarantees account liquidation during macro trends. Trades that fail must take the predetermined structural stop loss.

### Standard Architecture Rules:
1. **Dynamic Early Breakeven Trailing ($+0.35\text{R}$ or TP1):**
   In `agent-trade/index.ts`, as soon as price achieves $+0.35\text{R}$ Maximum Favorable Excursion (MFE) or touches `tp1`, the Stop Loss is immediately moved to Breakeven + Friction Buffer:
   $$\text{New SL} = \text{Entry Price} \pm \max(\text{Risk} \times 0.05, \text{Friction Buffer})$$
2. **True Friction-Compensated Breakeven Buffer:**
   Setting $SL = \text{Entry Price}$ yields a net negative PnL upon execution due to bid-ask spread and broker commissions (-$0.10 to -$0.50/lot). All Breakeven stops across `agent-trade`, `vps-poll`, `vps-history`, and `RaineInvestEA.mq5` must enforce a buffer covering 100% of spread plus commission points:
   - 5-digit Forex: $\ge 1.2\text{ pips}$ (`0.00012`)
   - JPY crosses: $\ge 1.5\text{ pips}$ (`0.015`)
   - Global Indices (`US30`, `US500`, `USTEC`, `DE30`, `JP225`): $\ge 0.50\text{ pts}$
   - Gold / Silver: $\ge \$0.25$
   - Crypto (`BTCUSD`, `ETHUSD`): $\ge \$2.00$
3. **Companion Scale-Out Quick Exit Lock:**
   When Leg A (Quick Exit) closes with status `WON`:
   - `RaineInvestEA.mq5` immediately shifts Leg B's (Runner) Stop Loss to `Entry + Buffer` locally within 0ms.
   - `vps-history` Section 2b calculates the buffered breakeven price and persists it into `trade_opportunities.stop_plan_json.stop`.
   - `vps-poll` ensures the active runner leg on the broker terminal reflects the updated stop.
4. **Strict Prohibition of Premature Bot Dumps for 24-Hour Assets:**
   `agent-trade`'s 4:00 PM NY EOD liquidation rule strictly applies ONLY to cash-settled equities and index futures whose underlying exchanges close. 24-hour assets (Forex/Crypto) are **never** dumped at a loss; if profitable at session close, their stop is moved to Breakeven, otherwise they are permitted to run to their structural targets or stop loss.

---

## ⚠️ 3X. Pareto 80/20 High-Conviction Universe Selection & Forex Drag Decommissioning

> [!IMPORTANT]
> **Quantitative Audit (2026-09-10):** A forensic analysis of all historical trades revealed that major and minor Forex pairs (`EURUSD`, `GBPUSD`, `NZDUSD`, `USDCAD`, `AUDUSD`, `GBPJPY`, `EURJPY`) generated **$>65\%$ of all signals and executions**, yet produced **net negative P/L (-$100+) and massive capital churn**. Currencies represent sovereign exchange rates stabilized by central banks that chop in 20–30 pip ranges over 75% of trading hours. Conversely, Crypto and Commodities (`BTCUSD`, `XAUUSD`, `XAGUSD`, `USOIL`, `US30`) generated **the vast majority of real, asymmetric account alpha** (led by `BTCUSD` at +$249.83 and `US30` at 60% win rate).

### The Pareto 80/20 Basket:
$$\mathcal{U}_{\text{Pareto}} = \{\mathbf{BTCUSD},\; \mathbf{ETHUSD},\; \mathbf{XAUUSD},\; \mathbf{XAGUSD},\; \mathbf{USOIL},\; \mathbf{UKOIL},\; \mathbf{US30}\}$$

### Standard Architecture Rules:
1. **Master System Settings Configuration:**
   `system_settings.trading_symbols` stores the canonical Pareto 80/20 universe:
   `["BTCUSD", "ETHUSD", "XAUUSD", "XAGUSD", "USOIL", "UKOIL", "US30"]`.
2. **Deactivation of Forex Swing Scheduler:**
   In `pg_cron`, `agent-swing-forex` (`jobid: 66`) is permanently deactivated (`active = false`). The system never executes automated 4-hour scans on dead currency pairs.
3. **Dynamic Settings Integration in Signal Engines:**
   - In `agent-day/index.ts`, the agent authenticates and queries `getTradingSymbols(supabase)` dynamically from `system_settings`, defaulting to the Pareto basket.
   - In `agent-swing/index.ts`, fallback `SWING_SYMBOLS` defaults to the Pareto basket.
   - Session priority rankings prioritize Metals, Oil, Crypto, and Dow Jones across London, NY, and Asian killzones.
4. **Focused News Sentiment Scanning:**
   In `agent-news/index.ts`, `validSymbols` and the LLM macro prompt are restricted exclusively to the 7 Pareto assets, dedicating 100% of external search and news monitoring credits to high-alpha catalysts.

---

## ⚠️ 3Y. Committed Portfolio Heat Cap & Pre-AI Throttling Telemetry (`REJECTED_BY_RISK_PRE_AI`)

> [!IMPORTANT]
> **Incident (2026-09-10):** `agent-day` and `agent-swing` repeatedly logged `REJECTED_BY_RISK_PRE_AI` with the message:
> `REJECTED: Aggregate Committed Portfolio Heat Cap breached. Current committed risk is $157.08 (14.0%). Adding $0.00 would exceed max heat budget of $89.50 (8.0%).`
> This occurred because 11 open positions (UKOIL, USDCAD, USDCHF, GBPUSD, ETHUSD, SPX500) held cumulative committed risk exceeding the master account's 8.0% heat budget.

### Standard Architecture Rules:
1. **Pillar 1 Aggregate Committed Portfolio Heat Cap:**
   In `packages/strategy/agent-risk.ts` (`validateAggregateCommittedHeat`), the total dollar risk across all `OPEN`, `PENDING`, `VPS_PENDING`, and `VPS_PROCESSING` trades is strictly capped at $\min(\text{heat\_pct}, 0.08) \times \text{portfolio\_capital}$:
   $$\text{Committed Risk} = \sum_{t \in \text{active}} \text{risk\_amount}_t \le \text{Capital} \times 0.08$$
   When this threshold is crossed, the Pre-AI risk filter immediately halts further signal origination to eliminate account drawdown cascading.
2. **Autonomous SRE Watchdog Monitoring (Probe 4J):**
   `agent-sre` calculates `committed_portfolio_heat_usd`, `max_heat_budget_usd`, and `heat_utilization_pct`. When utilization $\ge 100\%$, an advisory warning is included in the telemetry report:
   ```sql
   SELECT
     COALESCE(SUM(risk_amount), 0) AS total_committed_risk_usd,
     (SELECT portfolio_capital * 0.08 FROM user_risk_settings WHERE is_master_account = true) AS max_heat_budget_usd,
     ROUND((COALESCE(SUM(risk_amount), 0) / (SELECT portfolio_capital * 0.08 FROM user_risk_settings WHERE is_master_account = true) * 100)::numeric, 1) AS heat_utilization_pct
   FROM user_trades
   WHERE status IN ('OPEN', 'PENDING', 'VPS_PENDING', 'VPS_PROCESSING');
   ```
3. **Pending Approval Queue Backlog & Direction Conflict Guard (Probe 4K):**
   When operators generate manual setups (`is_manual: true`), signals enter `PENDING_APPROVAL`. If multiple setups accumulate on the same asset in opposing directions (e.g. `UKOIL SHORT` and `UKOIL LONG`), `agent-sre` Probe 4K raises an incident alert so operators prune stale entries before executing.

---

## ⚠️ 3Z. Pending Approval Directional Conflict Guard vs. Live Open Positions (Probe 4K-1)

> [!CAUTION]
> **Incident (2026-09-11):** 9 manual setups sat in `PENDING_APPROVAL` for >18 hours, including opposing `SHORT UKOIL` and duplicate `LONG UKOIL` entries when the PAMM account was already actively holding 2 live `LONG UKOIL` positions ($97.06 committed risk at 146% portfolio heat). If approved, the opposing setup would have hedged existing risk at double-spread friction while further exhausting margin.

### Standard Architecture Rules:
1. **Live Position Conflict Auto-Rejection (Probe 4K-1):**
   `agent-sre` hourly cross-references all `PENDING_APPROVAL` signals against active positions in `user_trades` (`OPEN`, `PENDING`, `VPS_PENDING`, `VPS_PROCESSING`). Any pending approval setup that directly opposes an active open position on the same asset is automatically reconciled to `status = 'REJECTED'` with reason `Auto-rejected by Agent SRE: Opposes active <SIDE> live position on <SYMBOL>`.
2. **Stale Duplicate Setup Pruning (Probe 4K-2):**
   When multiple pending approval setups accumulate on the same symbol and side, `agent-sre` retains the freshest setup and auto-expires older duplicates older than 12 hours (`status = 'EXPIRED'`).
3. **Internal Directional Conflict Alerting (Probe 4K-3):**
   If opposing unreviewed setups exist within the queue on an untraded asset, `agent-sre` raises an incident alert in telemetry and Telegram.

---

## ⚠️ 3AA. Cancelled Order `profit_usd: NULL` Trap & Stale `VPS_CLOSE` Reconciliation (Probe 4N)

> [!CAUTION]
> **Incident (2026-09-14):** 229 historical cancelled/unfilled limit orders sat in `user_trades` with `status IN ('CLOSED', 'VPS_CLOSE')` and `profit_usd IS NULL`. Because `profit_usd` was null, `exness-history-sync` treated all 229 orders as un-reconciled trades awaiting broker PnL on every 15-minute cron cycle. It repeatedly polled MetaAPI `/history-deals`, triggering HTTP 429 (`TooManyRequestsError: "accessing too many unexisting or undeployed trading accounts"`). This flooded `audit_log` with `METAAPI_RATE_LIMITED` and generated recurring false-positive `SRE_HEALTH_ALERT` warnings ("MetaAPI Service Degraded"). Additionally, an orphaned `UKOIL` trade remained stuck in `status = 'VPS_CLOSE'` for 4 days after its parent opportunity expired.

### Standard Architecture Rules:
1. **Zero-PnL Guarantee on Cancelled Orders:**
   Any trade transitioned to `status = 'CLOSED'` due to cancellation (e.g., missed fill, stale limit order > 8h/24h/48h, de-risking) MUST have `profit_usd = 0.00` explicitly set. A cancelled order never executed on the broker and will never generate a broker deal. Leaving `profit_usd IS NULL` traps background reconciliation jobs in an endless polling loop.
2. **Pre-Flight Filter in History Sync:**
   `exness-history-sync` strictly filters out orders with `open_price IS NULL` or cancellation error messages from external deal queries, automatically backfilling `profit_usd = 0.00`.
3. **Orphaned `VPS_CLOSE` Sweep (Agent SRE Probe 4N):**
   Hourly watchdog `agent-sre` scans for any trade stuck in `VPS_CLOSE` for > 24 hours whose parent opportunity is already `CLOSED` or `EXPIRED`, auto-healing it to `status = 'CLOSED'` with `profit_usd = 0.00`.
4. **Probe 4H `ai_risks` Sanitization:**
   When Probe 4H restores a prematurely rejected/expired opportunity to `ACTIVE` (because live open positions exist on the broker), it resets `ai_risks` to `'Managed by AI Risk Officer'` to eliminate stale rejection notices.

---

## ⚠️ 3AB. Dynamic Limit Anchor Variable Mutation & Swing Crash Telemetry (`agent-swing`)

> [!CAUTION]
> **Incident (2026-09-14):** In `agent-swing`, evaluating commodities (e.g. `XAUUSD`) caused an unhandled runtime error: `[Global Error] XAUUSD: Assignment to constant variable`. In the Origination Risk Governor, `const anchoredEntry` was declared as a constant, but when the stop distance exceeded allowable caps and triggered local Fibonacci reaction level rescue, code reassigned `anchoredEntry = rescuedEntry`. Furthermore, because `agent-swing` lacked `AGENT_CRASH` audit logging in its catch blocks, the failure was silent in `audit_log` and was undetected by `agent-sre` Probe 3.

### Standard Architecture Rules:
1. **Mutable Anchored Entry Declaration:**
   In all dynamic limit solvers and origination risk governors (`agent-swing`, `agent-day`), variables that may be clamped or anchored to alternative Fibonacci reaction levels MUST be declared with `let` (e.g. `let anchoredEntry = ...`).
2. **Mandatory `AGENT_CRASH` Audit Logging Parity:**
   Every agent pipeline catch block (both per-symbol and outer pipeline) MUST insert an `action = 'AGENT_CRASH'` record into `audit_log`:
   ```typescript
   await insertAuditLog(supabase, {
     actor_type: "SYSTEM",
     action: "AGENT_CRASH",
     entity_type: "swing_research",
     payload_json: { agent: "agent-swing", symbol, error: symbolErr.message, stack: symbolErr.stack, trace_id: traceId },
   }).catch(() => {});
   ```
   This guarantees that `agent-sre` Probe 3 detects any runtime exception within the hour.
3. **Diagnostic Query for Unhandled Agent Crashes:**
   ```sql
   SELECT id, action, payload_json->>'agent' as agent, payload_json->>'error' as error, created_at
   FROM audit_log
   WHERE action = 'AGENT_CRASH' AND created_at > NOW() - INTERVAL '24 hours'
   ORDER BY created_at DESC;
   ```

---

## ⚠️ 3AC. Autonomous Backward Limit Solver & Lower Timeframe (LTF) Drilldown Status Check Constraint (`agent-swing`)

> [!CAUTION]
> **Incident (2026-09-14):** In `agent-swing`, an S-Tier setup with a wide macro daily stop triggered the LTF Drilldown fallback to route execution to `agent-day`. When writing to `trade_opportunities`, the edge function attempted to insert `status: "PENDING_LTF_DRILLDOWN"`, which immediately failed with PostgreSQL error `23514: new row for relation "trade_opportunities" violates check constraint "trade_opportunities_status_check"`.

### Standard Architecture Rules:
1. **Autonomous Backward Limit Solver:**
   When an initial swing stop distance exceeds allowable account capital risk bounds ($1.5\%$ NAV at $0.01$ lot minimum), the Autonomous Backward Limit Solver mathematically computes a discounted limit entry:
   $$\text{CompliantEntry}_{\text{LONG}} = \text{SL} + \text{MaxAllowableStopDistance}$$
   $$\text{CompliantEntry}_{\text{SHORT}} = \text{SL} - \text{MaxAllowableStopDistance}$$
   If $\text{CompliantEntry}$ is within $1.5\times\text{ ATR}$ of the current market price, the entry is anchored to the limit with take profit targets dynamically re-expanded to maintain $\ge 1:1.75\text{ R:R}$.
2. **Canonical Status Enforcement for LTF Routing:**
   If the required pullback exceeds $1.5\times\text{ ATR}$, the setup is routed to Lower Timeframe (LTF) execution in `agent-day`. Because `trade_opportunities_status_check` strictly permits only:
   `('PENDING_APPROVAL', 'PUBLISHED', 'ACTIVE', 'EXECUTED', 'APPROVED', 'REJECTED', 'WON', 'LOST', 'EXPIRED')`,
   the parent opportunity inserted into `trade_opportunities` MUST use canonical `status = 'REJECTED'` with `ai_summary` tagged `[SWING][${tier}][LTF Drilldown]` and `ai_risks` noting the lower-timeframe routing.
3. **Cross-Timeframe Context Handoff:**
   In parallel with the `REJECTED` opportunity insertion, `agent-swing` inserts a record into `market_context` with `agent_persona = 'MACRO_SWING_DRILLDOWN'` and a 12-hour expiry. When `agent-day` runs its 30m cycle, it ingests this context to execute a precision intraday pullback entry with an institutional tight M30 stop.

---

## 4. External Integrations
Verify that external data pipelines and notification systems are alive.

- [ ] **News API Data Feed:** Ensure `agent-news` is successfully fetching and parsing Tavily news articles. (Check Edge Function logs for `agent-news` to ensure no `401 Unauthorized` or timeout errors).
- [ ] **Market Data Feed:** Confirm `agent-swing` is successfully retrieving real-time candle data for evaluation.

### 4A. Telegram Webhook & Broadcast Diagnostics
The `telegram-broadcast` edge function is triggered automatically via a Postgres Trigger (`on_signal_generated`) whenever a new `trade_opportunities` row is inserted. It also triggers on `user_trades` updates for rejected executions.

> [!CAUTION]
> **Incident (2026-09-02 & 2026-09-04):** Telegram signal broadcasts for A/S-Tier opportunities failed with `HTTP 400 Bad Request: can't parse entities: Character '(' is reserved` or `Character '.' is reserved` because unescaped parentheses `(${tier})` or unescaped decimal points in percentage strings (`${slPctStr}`) were inserted into MarkdownV2 template literals. All reserved characters in MarkdownV2 MUST be escaped with `escapeMd()`.

- [ ] **Verify Edge Function Logs & Audit Log:** In ClickHouse logs (`source = 'function_logs'`), verify `telegram-broadcast` shows `Broadcast complete. Success: >0, Failures: 0`. Additionally, query `audit_log` for any `TELEGRAM_BROADCAST_FAILURE` events:
  ```sql
  SELECT action, payload_json, created_at
  FROM audit_log
  WHERE action = 'TELEGRAM_BROADCAST_FAILURE'
    AND created_at > NOW() - INTERVAL '24 hours'
  ORDER BY created_at DESC;
  ```
- [ ] **Verify MarkdownV2 Escaping:** When constructing Telegram MarkdownV2 templates, ensure all reserved characters (`_`, `*`, `[`, `]`, `(`, `)`, `~`, `` ` ``, `>`, `#`, `+`, `-`, `=`, `|`, `{`, `}`, `.`, `!`) outside of markdown constructs are explicitly escaped with backslashes using `escapeMd()`.
- [ ] **Verify Webhook Secret Sync:** If the `telegram-broadcast` logs show a fast `401 Unauthorized` error when the database attempts to trigger it, the `WEBHOOK_SECRET` environment variable in the Edge Functions is out of sync with the database vault. Run `supabase secrets set WEBHOOK_SECRET=<decrypted_secret> --project-ref ktezlusdkqlfdwqrldtn` (fetching the secret from `vault.decrypted_secrets WHERE name = 'webhook_secret'`) to restore the pipeline.
- [ ] **Verify Bot Token:** Ensure `TELEGRAM_BOT_TOKEN` is correctly set in the Edge Function secrets. A missing or invalid token will result in HTTP 401 errors from the Telegram API within the edge function logs.
- [ ] **Test Delivery:** To safely verify delivery without broadcasting a fake signal to all users, you can manually invoke the edge function via the Supabase CLI or HTTP POST using a mock payload that mimics a `REJECTED` user trade for a specific test user's `user_id`.

---

## ⚠️ 4B. Edge Function Inter-Agent Call URL Standard (SUPABASE_URL vs WEBHOOK_URL)

> [!WARNING]
> **Incident (2026-09-01):** `agent-swing` failed during order revalidation with `TypeError: Invalid URL: 'undefined/agent-trade'` because it referenced `Deno.env.get("WEBHOOK_URL")` which is not set in Supabase Edge Runtime.

### Standard Rule:
When Edge Functions call other sibling Edge Functions directly via HTTP POST:
- Construct the base URL using:
  ```typescript
  const functionsUrl = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "") + "/functions/v1";
  await fetch(`${functionsUrl}/agent-trade`, { ... });
  ```
- Always pass authorization headers (`x-webhook-secret` or `x-cron-secret`) fetched from `Deno.env.get("WEBHOOK_SECRET") || Deno.env.get("CRON_SECRET")`.

---

## ⚠️ 4C. Telegram MarkdownV2 Reserved Decimal Point (`.`) & String Interpolation Standard

> [!CAUTION]
> **Incident (2026-09-04):** In `telegram-broadcast/index.ts`, dynamic price and percentage strings (e.g. `slPctStr = \`(-${slPct.toFixed(1)}%)\``) produced unescaped periods (e.g. `\(\-2.7\%\)`), causing Telegram's API to reject all signals with `400 Bad Request: can't parse entities: Character '.' is reserved at offset...`.

### Standard Rule:
In any Telegram broadcast formatting:
1. Wrap all dynamic number formatters (including `.toFixed()`, percentage calculations, and price levels) with `escapeMd()`:
   ```typescript
   const slPctStr = slDistance > 0 ? ` \\(${escapeMd(`-${slPct.toFixed(1)}%`)}\\)` : "";
   const tpPctStr = tpDistance > 0 ? ` \\(${escapeMd(`+${tpPct.toFixed(1)}%`)}\\)` : "";
   ```
2. When a Telegram API error occurs, `telegram-broadcast` must catch the exception, log full error details, and insert an audit event `TELEGRAM_BROADCAST_FAILURE` to ensure immediate detection by `agent-sre` and engineers.

---


## 5. API Quotas & External Dependency Balances
Sudden failures across agents or broker executions are almost always tied to hard limits on third-party API accounts running out of prepaid credits. Do not wait for `429 Too Many Requests` errors; proactively check these balances daily.

- [ ] **AI Provider Balance (`agent-day`, `agent-swing`, `agent-news`, `agent-post-mortem`):** 
  - Check which provider is active (`AI_PROVIDER` function secret: `claude` by default, or `openai`).
  - Claude: log into the [Claude Console billing page](https://platform.claude.com/settings/billing). OpenAI: the [OpenAI Billing Dashboard](https://platform.openai.com/account/billing).
  - Verify that the prepaid credit balance is > $50.
  - Verify that auto-recharge is active and the attached credit card has not expired.
- [ ] **MetaAPI Quota & Billing (`agent-trade`, `position-manager`):** 
  - Log into the [MetaAPI Portal](https://app.metaapi.cloud/billing).
  - Check the active subscription tier and ensure you have not exceeded your monthly MT5 execution quota or request concurrency limits.
  - **Rate Limit Check:** Ensure historical data concurrency does not exceed 5 requests. If you see `429 TooManyRequestsError` in `agent-swing`, verify that the symbol loop is executing sequentially.
  - Ensure the billing method is up to date to prevent sudden API suspension.
- [ ] **Tavily Search Credits (`agent-news`):** 
  - Log into the [Tavily Developer Dashboard](https://app.tavily.com/home).
  - Check the remaining API calls for the current billing cycle. Ensure there is enough headroom to survive a high-volatility news day where `agent-news` may poll more frequently.
- [ ] **VPS & MT5 Health (`vps-poll`):** 
  - The `vps-poll` Edge Function should log a 200 OK ping every 15 seconds. If `vps-poll` logs suddenly stop or show `5xx` errors, the Windows VPS hosting the MetaTrader 5 EA has either lost internet connectivity, restarted, or the EA was detached from the chart. Log into the VPS remotely via RDP to ensure MT5 is running with Auto Trading enabled.

---

## ⚠️ 5B. MetaAPI History Polling Redundancy & Rate Limit (HTTP 429) Mitigation

> [!WARNING]
> **Incident (2026-09-10):** In `exness-history-sync`, background polling every 15 minutes queried MetaAPI `/history-deals` whenever open trades existed in `user_trades`. Because the zero-latency Windows VPS EA architecture is the primary source of truth (streaming live deal closures to `vps-history`), continuously querying MetaAPI for open positions generated recurring `HTTP 429 TooManyRequestsError: "It seems like you are trying to access too many unexisting or undeployed trading accounts..."` and `504 TimeoutError` warnings.

### Standard Architecture Rule:
1. **VPS-Primary Exclusivity:** When `user_risk_settings.vps_last_heartbeat` is active (< 5 minutes latency), `exness-history-sync` must bypass polling MetaAPI for open positions. The EA on the VPS calls `vps-history` immediately upon deal closure.
2. **Targeted Failover Sync:** `exness-history-sync` only queries MetaAPI when:
   - Specific trades are marked `CLOSED` / `VPS_CLOSE` but lack a computed `profit_usd` (missed callbacks), OR
   - The MT5 VPS EA bridge is offline/degraded (> 5 minutes latency), initiating emergency failover sync.
3. **HTTP 429 Circuit-Breaker & Telemetry:** When MetaAPI returns HTTP 429, `exness-history-sync` logs `METAAPI_RATE_LIMITED` to `audit_log`, which `agent-sre` Probe 8D monitors and reports to prevent account suspension.

---

## ⚠️ 5C. OpenAI Reasoning Model Parameter Compliance (`max_completion_tokens`) & `AI_API_ERROR` Telemetry

> [!NOTE]
> **Since 2026-12:** agents no longer call a provider directly. All LLM calls go through `packages/core/llm/` (`llmText`, `llmJson`, `llmToolDecision`), selected by the `AI_PROVIDER` secret (`claude` default, `openai` optional). The OpenAI provider (`packages/core/llm/openai.ts`) applies the `max_completion_tokens` rule below centrally; the Claude provider uses `max_tokens` with adaptive thinking and server-side fallbacks. Credit exhaustion on either provider is logged as `AI_QUOTA_EXHAUSTED`, and `agent-sre` alerts with the active provider's billing link (audit action `AI_QUOTA_ALERT`).

> [!CAUTION]
> **Incident (2026-09-14):** When migrating `agent-news` and sibling agents to OpenAI reasoning models (e.g., `gpt-6-astra`, `o1`, `o3`), requests passing `max_tokens` failed with HTTP 400 `invalid_request_error: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."`. Furthermore, non-quota OpenAI errors were previously logged only to console without inserting `AI_API_ERROR` into `audit_log`, making parameter failures invisible to database telemetry.

### Standard Architecture Rules:
1. **Reasoning Model Token Parameter Branching:**
   Any direct HTTP or SDK call to OpenAI MUST dynamically detect reasoning / Astra models and use `max_completion_tokens`:
   ```typescript
   const currentModel = Deno.env.get("OPENAI_MODEL") || "gpt-6-astra";
   const isReasoning = currentModel.includes("astra") || currentModel.startsWith("o") || currentModel.includes("gpt-5") || currentModel.includes("gpt-6");
   const payload: any = {
     model: currentModel,
     messages: [...]
   };
   if (isReasoning) {
     payload.max_completion_tokens = 1500;
   } else {
     payload.temperature = 0.0;
     payload.max_tokens = 500;
   }
   ```
2. **Universal `AI_API_ERROR` Audit Logging:**
   When OpenAI returns `aiData.error`, the edge function MUST record an audit log event with action `AI_API_ERROR` (or `AI_QUOTA_EXHAUSTED` if quota related):
   ```typescript
   const isQuotaExhausted = errStr.includes("credit_balance_exhausted") || errStr.includes("insufficient_quota");
   await supabase.from("audit_log").insert({
     actor_type: "SYSTEM",
     action: isQuotaExhausted ? "AI_QUOTA_EXHAUSTED" : "AI_API_ERROR",
     entity_type: "macro_scout",
     payload_json: { error: aiData.error.message || errStr, code: aiData.error.code, param: aiData.error.param, headline: title },
     created_at: new Date().toISOString()
   }).catch(() => {});
   ```
3. **Agent SRE Telemetry Sweep (Probe 8C):**
   `agent-sre` Probe 8 sweeps `audit_log` for `action.eq.AI_API_ERROR` and raises `🚨 OpenAI API / Parameter Error` alerts so syntax or parameter mismatches are flagged in real-time.

---

## 6. Trade Resolution & AI Post-Mortems (`resolve-outcomes`)
The system features an autonomous trade simulator that monitors active trades against live price action. When a trade hits its Stop Loss, it triggers an AI Post-Mortem.
- [ ] **Outcome Grading:** Query `trade_opportunities` to ensure signals are correctly transitioning from `APPROVED` to `WON` or `LOST`.
- [ ] **AI Post-Mortems:** Verify the `resolve-outcomes` edge function is firing correctly (no 5xx errors) and generating Post-Mortem text inside `ai_summary` for lost trades.

---

## ⚠️ 6A. Trade Resolution Diagnostic — 0% Win Rate (Take Profit Omission)

> [!CAUTION]
> **Incident (2026-08-18):** `agent-swing` and `agent-day` generated a mathematical 0% Win Rate because the live active sweep loops were strictly checking if the live price hit the Stop Loss, but completely omitted the logic to check if the Take Profit was hit. Winners sat in `APPROVED` purgatory until they either expired or retraced to hit Stop Loss. 

### Step 1 — Check for 0% Win Rate Anomaly
If the `WIN RATE (30D)` on the Vault Dashboard falls to exactly 0% with a deep negative Net R-multiple, run this query to check if there are aged trades stuck in `APPROVED` that should have been marked `WON`:

```sql
SELECT symbol, side, status, created_at
FROM trade_opportunities
WHERE status = 'APPROVED'
  AND created_at < NOW() - INTERVAL '1 hour';
```

### Step 2 — Verify Active Sweep Take Profit Logic
Check the edge function logs for `agent-swing` and `agent-day` and look for the keyword `[Validation] WON`. 
If you only see `[Validation] LOST` and never `WON`, the Take Profit sweep logic may have been reverted or omitted. Ensure the live loop always contains the validation checks for both `stopLoss` and `takeProfit`.

## 7. Treasury Management & Solvency (`agent-treasury`)
The system calculates the aggregate Solvency Ratio (Assets / Liability) and syncs master account balances with Exness.

- [ ] **Treasury Accounts & Balance Verification:** Ensure `treasury_accounts` contains active broker (`account_type = 'BROKER'`) and bank (`account_type = 'BANK'`) balances so `get_total_assets` calculates assets correctly.
- [ ] **Snapshot Generation:** Verify the `treasury_snapshots` table is generating rows correctly:
```sql
SELECT id, snapshot_timestamp, total_customer_liability, total_assets, solvency_ratio, notes
FROM treasury_snapshots
ORDER BY snapshot_timestamp DESC
LIMIT 5;
```
- [ ] **Solvency Safety & Execution Flag:** Ensure the `solvency_ratio` in `treasury_snapshots` and `system_settings` (`treasury_status`) remains ≥ 1.0. A ratio below 1.0 triggers an autonomous `Treasury Insolvency Lockout` inside `agent-trade`.
```sql
SELECT key, value
FROM system_settings
WHERE key = 'treasury_status';
```
- [ ] **Autonomous De-Leveraging (Emergency Trimming):** If Treasury Solvency falls below 1.0, verify the Position Manager is actively intervening to protect capital. Check the edge function logs for `agent-trade` for `DE-LEVERAGING: Moving SL to Breakeven` or `DE-LEVERAGING: Partially closing 50%`.
- [ ] **Exness Balance & Solvency Sync:** Check the edge function logs for `agent-treasury` to ensure it is authenticating properly, updating broker balances (`action = 'SYNC_BALANCE'`), and calculating solvency snapshots (`action = 'SNAPSHOT'`).

## 8. Subscription Billing & Email Communications Desk (`paystack-webhook`, `email-campaigns`)
The backend manages recurring billing and automated lifecycle campaigns.
- [ ] **Billing Webhooks & Recurring Charges:** Check Edge Function logs for `paystack-webhook` and `process-recurring-billing`. Ensure there are no authentication or timeout errors preventing active subscriptions.
- [ ] **Email Delivery & Lifecycle Campaigns:** Verify `email-campaigns` is executing Day 0 onboarding webhooks on `auth.users` insert and Day 3/Day 7 drip campaigns via Resend without errors.

## 9. Autonomous SRE Agent (`agent-sre`) & Self-Healing Watchdog

The `agent-sre` edge function runs automatically every hour at `:15` via `agent-sre-poll`. It serves as the primary autonomous guardian of system reliability.

### 9-Point Diagnostic Probes
1. **`pg_cron` Health**: Executes `check_cron_failures()` RPC to detect any failed background jobs.
2. **Network & HTTP Integrity**: Scans `net._http_response` for 4xx/5xx responses or DNS errors in the last hour.
3. **Agent Crash Detection**: Queries `audit_log` for `action = 'AGENT_CRASH'` entries.
4. **Signal & Trade Pipeline Integrity**: Scans for orphaned `PUBLISHED`, orphaned `APPROVED`, and desynced trades.
5. **Broker Execution Errors**: Scans `user_trades` for recent `status = 'FAILED'` records (MT5 error codes 10014, 10015, 10016, 10019) in the last hour.
6. **MT5 VPS Bridge Connectivity**: Verifies `user_risk_settings.vps_last_heartbeat` latency (< 3 mins).
7. **Market Data Freshness**: Validates `market_data_pti` candle flow for active symbols (< 2.0h latency during open sessions).
8. **AI Model Outage & Timeout Sweep**: Scans `audit_log` for recent `API_TIMEOUT` spikes in the last hour (detecting OpenAI outages or access limits).
9. **Account Drawdown & Circuit Breaker Guardrails**: Monitors all active PAMM accounts against daily drawdown (5%) and total maximum drawdown (10%) limits.
10. **Treasury Solvency**: Verifies `system_settings.treasury_status` solvency ratio ≥ 1.0.

### Autonomous Self-Healing Actions
When non-critical desyncs are detected, `agent-sre` auto-remediates without human intervention:
- **Desynced Closed Trades**: If a trade is marked `OPEN` but has a computed `profit_usd`, transitions to `WON` or `LOST`.
- **Stale Unfilled Pending Orders (Probe 4D)**: If an order has `open_price IS NULL` and is > 48h old, cancels it to `CLOSED` with `profit_usd = 0.0` and marks the parent opportunity `EXPIRED`.
- **Completed Opportunities**: If a parent opportunity remains `ACTIVE`/`APPROVED` but has 0 remaining open trades, reconciles it to `WON` (if total net PnL > 0), `LOST` (if total net PnL < 0), or `EXPIRED` (if 0 trades / 0 profit).
- **Desynced Opportunity Status (Probe 4H)**: If an opportunity is prematurely marked `EXPIRED`, `REJECTED`, or `CLOSED` while live open positions exist in `user_trades`, restores it to `ACTIVE` and resets `ai_risks = 'Managed by AI Risk Officer'`.
- **Orphaned VPS_CLOSE Trades (Probe 4N)**: If a trade remains in `VPS_CLOSE` for > 24 hours and its parent opportunity is already expired/closed, reconciles it to `CLOSED` with `profit_usd = 0.0`.
- **Conflicting Approval Backlog (Probe 4K)**: Automatically rejects `PENDING_APPROVAL` setups that directly oppose live open broker positions, and prunes duplicate setups older than 12h.
- **Audit Logging & Incident Alerts**: Inserts `SRE_AUTO_REMEDIATION` and `SRE_HEARTBEAT` / `SRE_HEALTH_ALERT` into `audit_log`, and sends an HTML Telegram alert to administrators only when anomalies or active remediations occur.

---

> [!CAUTION]
> If any critical execution pipelines (such as missing `user_trades` for `APPROVED` signals) or external broker integrations are failing, escalate to the Engineering Team immediately and consider temporarily disabling `isAutoTradingEnabled` in global settings to prevent orphaned signals.

> [!TIP]
> Use the internal logging tables (`audit_log`) and Edge Function execution logs to rapidly pinpoint which layer of the system (Pre-AI, Cognitive AI, or Execution Desk) is responsible for abnormal rejections.

> [!NOTE]
> **Post-Event Consolidation (Normal Behaviour):** After a major central bank event (e.g., FOMC, ECB rate decision), it is normal for all signals on Gold, Silver, Oil, and Crypto to show `INFLECTION_POINT_WAIT` rejections for 2–6 hours while the market finds direction. This is the system working correctly. Do not override unless a clear breakout or sweep pattern has formed on the 1H or 4H chart.


