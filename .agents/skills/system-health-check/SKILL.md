---
name: system-health-check
description: Run a system health check of RaineInvest (Supabase invest schema, edge functions, cron jobs, agents, managed agents) and propose fixes. Use when asked for a "system health check" or "health check".
---

# System Health Check

RaineInvest runs in the shared Supabase project `gllwpzoiiqajxqznwago`, schema `invest`.

- Only run read-only `SELECT`s.
- Never touch `public`.
- Any fix that writes to the database, merges, deploys or turns on trading needs the owner's go-ahead first.

## Steps

Follow **section 0, "Current runbook"**, of `docs/System Health Checklist.md`, in this order:

1. **agent-sre's verdict:** the last 12 `SRE_HEARTBEAT` / `SRE_HEALTH_ALERT` rows (0.1). Check that each alert is a real fault before acting on it. A probe can be wrong too: see the 21 Dec "Structural R" false alarm.
2. **Cron jobs:** run counts, failures and last status for every `invest-*` job (0.2).
3. **HTTP responses and logs:**
   - `net._http_response` (about 6h of history).
   - Edge-function status codes and error/warning logs through the Supabase MCP `query_logs` (0.3).
   - Separate the known noise listed there from real faults.
4. **Audit log by action:** last 14h (0.4). Look at the mix of `REJECTED_BY_*` reasons, `AGENT_CRASH`, `AI_API_ERROR`, MetaAPI errors and broker reconciliation mismatches.
5. **Data freshness and pipeline state** (0.5):
   - market data and the treasury;
   - MACRO_SCOUT and raine-news shadow rows;
   - analyst proposals;
   - open and unscored signals;
   - open trades.
6. **Managed agents:** run the **managed-agents** workflow with `status` checked (read-only) (0.6).
7. **Safety state:** auto trading off, `invest-agent-trade` unscheduled, no kill switch (0.7).
8. **Read the code behind each anomaly** before proposing a fix. Each probe lives in:
   - `supabase/functions/agent-sre/index.ts`;
   - `packages/core/health-checks.ts`, whose rules are tested in `health-checks.test.ts`.

## Report

1. A table of each area with ✅, ⚠️ or ❌ and the evidence (counts and times).
2. Each fault: its cause (file and line), its impact, and the smallest fix, ranked by impact.
3. What you changed, if anything, and what needs the owner's approval.

When a check finds a fault class that the runbook or agent-sre doesn't cover, add it:
- a rule plus a test in `packages/core/health-checks.ts`;
- a line in runbook section 0;
- a line in this file.

## Notes

- Sections 1 to 5 of the checklist are history. They describe incidents from the VPS/OpenAI era, when the system used the `public` schema. Use them for background only; their SQL may name tables or RPCs that no longer exist in `invest`.
- `scripts/full_health_audit.sql`, `scripts/healthcheck.sql` and `scripts/comprehensive_healthcheck.py` come from that era. Prefer the runbook queries.
