---
name: system-health-check
description: Run a system health check of RaineInvest (Supabase invest schema, edge functions, cron jobs, agents, live execution, managed agents), propose fixes, and record what was learned. Use when asked for a "system health check" or "health check".
---

# System Health Check

RaineInvest runs in the shared Supabase project `gllwpzoiiqajxqznwago`, schema `invest`. Live trading is on for the owner's master account.

- Only run read-only `SELECT`s.
- Never touch `public`. Never print secret values.
- Any database write, merge, deploy, cron change or anything that trades needs the owner's go-ahead first. Flag breaking changes before they run.

Each check learns from the last one through the **findings log** (runbook 0.0 in `docs/System Health Checklist.md`). Start there and end there.

## Standard prompt

> Run a system health check using the system-health-check skill, runbook section 0 of `docs/System Health Checklist.md`, and agent-sre. Learn from the findings log first, check every area, classify each finding with evidence, propose ranked fixes, and record what you learned in one PR.

## Steps

Follow **section 0** of the checklist, in this order:

1. **Learn from history (0.0).**
   - Re-test every finding that is not `resolved` or `false alarm`.
   - For each fix shipped since the last check, compare the error count before and after, with times.
   - Mark each one resolved, monitoring, recurred or still open.
2. **agent-sre's verdict (0.1).**
   - Read the last 12 `SRE_HEARTBEAT` / `SRE_HEALTH_ALERT` rows. Confirm each alert against the raw data: a probe can be wrong (21 Dec "Structural R").
   - Review every `SRE_AUTO_REMEDIATION` from the last 14 hours. agent-sre writes to the database itself: it expires signals, cancels unfilled orders and re-labels trades. Check that each change was right and touched no live or manual position.
3. **Cron jobs (0.2):** runs, failures and last status for every `invest-*` job, including the fx-majors jobs. For a run that looks late, read `net._http_response.created`: worker restarts delay queued requests.
4. **Critical function logs (0.3).** Use `query_logs` (`function_logs`, error and warning levels), grouped by function and message, for:
   - agent-day, agent-swing, agent-news, agent-trade, position-manager;
   - resolve-outcomes, exness-history-sync, telegram-broadcast, analyst-mcp, agent-sre.

   Group `[Bars] MetaApi candles failed` by symbol and reason. Watch for repeated 5xx, timeouts near 150s, `AGENT_CRASH`, `AI_API_ERROR`. Separate the known noise from real faults.
5. **Audit log and gate mix (0.4).**
   - The `REJECTED_BY_*` mix: one reason at 100% for hours means a broken filter, unless it is a stand-aside rule.
   - `VOLATILITY_LOCKOUT` rows written as `GLOBAL` (they block nothing; see 0.0).
   - Headlines filed under the wrong symbol.
   - `BROKER_RECONCILIATION_MISMATCH`, leaving out the owner's manual trades.
6. **Data freshness (0.5).** Explain expected gaps: session close, weekends, quiet news days.
7. **Live execution safety (0.7).**
   - `auto_trading_enabled`.
   - `EXECUTE_TIERS` and `SIGNAL_PUBLISH_MODE` from the last `deploy-functions` log.
   - The drawdown baseline against live capital.
   - Stale `PENDING_APPROVAL` rows.
   - Positions against the broker.
   - Any kill switch.
8. **Managed agents (0.6):** the **managed-agents** workflow with `status` only.
9. **Classify each finding** as a real fault, expected behaviour or a probe error, with counts, times and log lines. Read the code behind every real fault before proposing a fix. The probes live in:
   - `supabase/functions/agent-sre/index.ts`;
   - `packages/core/health-checks.ts`, tested in `health-checks.test.ts`.

## Report

Follow runbook 0.8:

1. A table of each area with ✅, ⚠️ or ❌ and the evidence.
2. What was fixed, what came back, and what is still open since the last check.
3. Each real fault, ranked by impact, with:
   - its cause (file and line);
   - the smallest fix;
   - its risk, and whether it changes trading;
   - how the next check will tell that it worked.
4. What needs the owner's approval.
5. Open questions to test at the next check.

## Record what you learned

In one PR; do not merge it:

- Update the findings log (0.0): status changes, and new rows with date, evidence and next step.
- Correct any stale step in runbook section 0 or in this file.
- For a new fault type, add a rule and a test in `packages/core/health-checks.ts`, so agent-sre catches it every hour.
- Add newly found false alarms to the known noise in 0.3.

Keep the log honest: a fix is `monitoring` until a later check shows the errors stopped. A finding whose fix needs a trade-off is `needs decision`, not `open`.

## Notes

- Sections 1 to 5 of the checklist are history. They describe incidents from the VPS/OpenAI era, when the system used the `public` schema. Use them for background only; their SQL may name tables or RPCs that no longer exist in `invest`.
- `scripts/full_health_audit.sql`, `scripts/healthcheck.sql` and `scripts/comprehensive_healthcheck.py` come from that era. Prefer the runbook queries.
- Account capital and the drawdown baseline are in `invest.user_risk_settings` (`portfolio_capital`, `high_water_mark_equity`, `daily_starting_equity`).
