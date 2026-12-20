# Managed analyst (Claude Managed Agents)

The `raine-analyst` agent runs on Anthropic's Claude Managed Agents platform and analyses the markets on a schedule. It is in **shadow mode**: it writes to `invest.analyst_proposals` only, beside the existing agent-day and agent-swing functions, and nothing it writes is executed.

## How it fits

```
Anthropic (scheduled deployment) ── session: raine-analyst (Claude)
        │  MCP tool calls, bearer token injected from the vault
        ▼
Supabase edge function analyst-mcp
   list_candidates      shared pre-AI gates (packages/strategy/analyst-gates.ts)
   get_market_snapshot  live MetaAPI bars + indicators + pivots + macro (analyst-snapshot.ts)
   submit_assessment    server-side checks (analyst-proposal.ts) → invest.analyst_proposals
```

- **Deterministic work stays in code:** market data, indicators, gates and level checks run in the edge function, and the model only reads their output.
- **The model decides and explains;** the server decides what is stored. It re-runs the gates, then checks the levels: correct side of entry, reward to risk of at least 1.5 after spread and slippage, and entry within 3 ATR of the current price. It also enforces a cooldown per symbol and direction (6h intraday, 72h swing, 24h after a loss).
- **No path to an order:** `analyst_proposals` has no execution triggers. Only the service role can read it.
- **Agent loop:** it runs on Anthropic's side, so the 150-second edge-function limit applies to each tool call, not to the whole run.

## Files

| File | Resource |
|---|---|
| `agents/raine-analyst.md` | Agent: model, MCP server, tool allowlist; the body is the system prompt |
| `environments/analyst.yaml` | Cloud environment, limited networking (the MCP server only) |
| `vaults/analyst.yaml` | Vault that holds the analyst-mcp bearer token |
| `deployments/analyst-*.yaml` | One deployment per profile, each with a budget cap. Schedules are commented out. |
| `claude-lock.json` | Resource IDs written by `ant apply`; commit it |

## Setup (each step needs the owner's go-ahead)

1. Apply migration `invest_13_analyst_proposals`.
2. Merge, then run **deploy-supabase-functions**. It deploys `analyst-mcp` and stores `ANALYST_MCP_TOKEN`, which is derived from `WEBHOOK_SECRET` unless an `ANALYST_MCP_TOKEN` secret is set.
3. Run the **managed-agents** workflow with `apply` checked. This creates the agent, environment and vault, and opens a PR with `claude-lock.json`. Merge that PR.
4. Run **managed-agents** with `set_mcp_token` checked. It stores the same token in the vault.
5. Copy the vault's `vlt_…` ID from `claude-lock.json` into `vault_ids` in both deployment files. Merge, then run **managed-agents** with `apply_deployments` checked.
6. Start one run by hand (`ant beta:deployments run --deployment-id …`, or **Run** in the Console). Check the session transcript and the rows in `invest.analyst_proposals`.
7. Uncomment `schedule:` in the deployment files and apply again.

To stop the analyst, pause the deployments (Console, or `ant beta:deployments pause`). Anything already stored stays in the shadow table.

## Cost controls

- **Per-run cap:** each deployment has a `budget` ($3 intraday, $4 swing at list price). A run pauses when it reaches the cap.
- **Fewer symbols analysed:** the gates run before any snapshot, so closed or illiquid symbols cost no model tokens.
- **Rough schedule:** intraday runs 11 times on each weekday, and swing once a day.

## Retiring agent-day and agent-swing

Compare `analyst_proposals` with `trade_opportunities` over the same weeks, once outcomes are resolved for both. Only switch execution to the managed analyst if it does at least as well. That switch will be its own PR. Execution will stay in agent-trade, behind the risk gates and the PENDING_APPROVAL step.
