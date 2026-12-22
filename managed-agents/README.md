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
| `deployments/analyst-*.yaml` | One deployment per profile, each with a budget cap |
| `agents/raine-news.md` | The news agent (see [raine-news](#raine-news-managed-news-analyst) below) |
| `environments/news.yaml` | Its environment: limited networking, the MCP server plus the news and official sites the web tools may reach |
| `vaults/news.yaml` | Vault that holds the news-mcp bearer token |
| `deployments/news-hourly.yaml` | Hourly news run (weekdays :07, 06:07-20:07 UTC) for the default symbols, $2 budget cap per run |
| `deployments/news-fx-hourly.yaml` | Hourly news run (weekdays :37, 06:37-20:37 UTC) for the seven forex majors, its own $2 budget cap |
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

---

# raine-news: managed news analyst

`raine-news` is the managed-agent version of `agent-news` (the MACRO_SCOUT). It is in **shadow mode**: it writes to `invest.market_context` under the persona `NEWS_ANALYST_SHADOW` only, nothing that trades or publishes reads those rows, and `agent-news` keeps running unchanged beside it.

## How it fits

```
Anthropic (deployment raine-news-hourly) ── session: raine-news (Claude)
        │  MCP calls (bearer token from the raine-news vault)      web_search / web_fetch
        ▼                                                          (Anthropic's servers, news and
Supabase edge function news-mcp                                     official sites only)
   list_news_symbols        symbols agent-news covers, market-open state, live MACRO_SCOUT view
   get_headlines            agent-news's sources (Tavily news + RSS), fresh and non-social only,
                            each with a headline_id; high-impact calendar (macro_oracle_context)
   submit_news_assessment   server-side checks (packages/core/news-analyst.ts)
                            → invest.market_context, agent_persona NEWS_ANALYST_SHADOW
```

- **The model researches, weighs evidence and explains; the server decides what is stored.** `submit_news_assessment` checks the symbol, rejects evidence that is not an http(s) URL, is social media, has no or a future publish time, or repeats a URL. A BULLISH or BEARISH bias needs at least two independent publishers (different publisher domains) with evidence from the last 72 hours; otherwise it is stored as NEUTRAL with the reason and confidence capped at 50. The narrative is capped at 1200 characters and the horizon is clamped to 1-24 hours (default 4). One row per symbol per UTC hour.
- **Provenance:** each evidence item is marked `headlines` when its `headline_id` verifies (an HMAC that get_headlines issued for that URL in the last 3 hours) or `web` when the agent found it itself.
- **Stored row:** `timeframe '1H'`, `expires_at` = now + horizon, `macro_bias` BULLISH/BEARISH/NEUTRAL (the table's CHECK constraint), and in `key_levels`: confidence, horizon, requested bias, forced-neutral reason, independent publishers, accepted and rejected evidence, and the MACRO_SCOUT bias live at submission.
- **No path to an order or a message:** news-mcp never writes `trade_opportunities`, never calls Telegram and never calls MetaAPI.
- **Shadow isolation:** every reader of `market_context` either filters by persona (agent-swing, agent-news, agent-day's news reads) or by a lockout `macro_bias` the shadow rows cannot have (agent-trade, agent-risk, the lockout guards). agent-day's agent-context read and the admin dashboard's macro widget exclude `NEWS_ANALYST_SHADOW` explicitly, and migration `invest_20_news_shadow_context` hides the rows from signed-in users.

## Setup (each step needs the owner's go-ahead)

1. Apply migration `invest_20_news_shadow_context` (RLS: signed-in users cannot read the shadow rows).
2. Merge, then run **deploy-supabase-functions**. It deploys `news-mcp` and stores `NEWS_MCP_TOKEN`, which is derived from `WEBHOOK_SECRET` (label `raineinvest-news-mcp-v1`, `scripts/ci/news-mcp-token.sh`) unless a `NEWS_MCP_TOKEN` secret is set. news-mcp reuses the existing `TAVILY_API_KEY`.
3. Run the **managed-agents** workflow with `apply` checked. This creates the raine-news agent, environment and vault (and updates the analyst ones only if their files changed), and opens a PR with `claude-lock.json`. Merge that PR. Check the plan first: the web tools' domain lists are validated when the agent is created, and a site the search provider will not serve is a 400; drop it from both lists and retry. The sites that block Claude were removed on 20 Dec 2026 (see the comment in `environments/news.yaml`); their stories still reach the agent through get_headlines.
4. Run **managed-agents** with `set_mcp_token` checked. It stores each token in its own vault (analyst-mcp and news-mcp), skipping a vault that is not in the lock file yet.
5. Copy the raine-news vault's `vlt_…` ID from `claude-lock.json` into `vault_ids` in `deployments/news-hourly.yaml`. Merge, then run **managed-agents** with `apply_deployments` checked. (Deployment files without a `vlt_` ID are left out of plans and applies.)
6. Start one run by hand: run **managed-agents** with `run_news_once` checked (or **Run** in the Console). Check the transcript, the session's list cost, and the new rows (`select * from invest.market_context where agent_persona = 'NEWS_ANALYST_SHADOW' order by created_at desc`).
7. Uncomment `schedule:` in `deployments/news-hourly.yaml` and apply again.

## Cost controls

- **Per-run cap:** the deployment's `budget` is $2 at list price (`amount: "200"`, cents). A run pauses at the cap; the overshoot is at most one model request. Web searches and fetches are part of the session's list cost.
- **Small reads:** `web_fetch` returns at most 8,000 tokens of page text; get_headlines returns at most 12 headlines per symbol; the default is the 7 tier-1 symbols.
- **Rough schedule:** 15 runs per weekday (06:07-20:07 UTC), none at weekends, so at most about $30 a weekday and $150 a week if every run hit the cap. Expect less; check `usage.list_cost` on the first manual runs and lower the cap or the symbol list if needed.
- **Tavily:** each get_headlines call makes two Tavily searches (the same API key agent-news uses), so about 14 per run.

## How to stop it

Pause the deployment (Console, or `ant beta:deployments pause --deployment-id …`). To cut it off at the server as well, remove the `NEWS_MCP_TOKEN` function secret: news-mcp then refuses every request (503). Rows already stored stay as shadow rows and expire on their own.

## Comparing it with agent-news

`scripts/news-shadow-comparison.sql` (read-only) scores both agents on the same windows: for every expired shadow row it takes the MACRO_SCOUT bias that was live at that moment and the close at the start and end of the shadow's horizon from `market_data_pti`, then reports per symbol the directional hit rate, overall accuracy and average signed move for each agent.

**Promotion criterion:** replace agent-news's sentiment scout with raine-news only if, over at least 4 weeks of rows, the shadow's bias is more accurate than MACRO_SCOUT's (directional hit rate and overall accuracy both higher, on a sample large enough to mean something). That switch will be its own PR; agent-news's calendar, lockout and rule work stays in code either way.
