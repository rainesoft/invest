# Gap Analysis: profitability and measurement (December 2026)

This review covers the README, `docs/Multi Agent Architecture.md`, `docs/Backtesting.md`, the intraday and
swing agents, the risk and sizing code, and the live `invest` schema.

The main finding: **the system cannot tell whether it makes money.** Without honest numbers, every other
change is a guess. So this change fixes measurement first and adds a gate that uses those numbers.

## Where things stand (live data, 19 Dec 2026)

- **Track record.** `trade_opportunities` holds 12 signals, all from 18 Dec. None was ever scored
  (`r_multiple` is null on every row).
  - agent-sre expired 10 of them before the fix in #86.
  - agent-day's own 10-hour TTL expired one.
- **7-day funnel.** 343 research runs produced 11 approved signals.
  - Most rejections came from these filters, in order:
    1. deterministic filters: 78;
    2. weekend proximity: 61;
    3. correlation basket: 58;
    4. AI: 26.
  - No filter has ever been checked against outcomes.
- **Live trading is off.** `invest-agent-trade` is unscheduled. So nothing has been tested against real
  fills either.

## What-if scoring of every recorded signal (18 Dec 2026)

This section asks what each signal would have earned if traded exactly as issued. Every signal with
levels was replayed through the new scorer:
- **Signals scored:** the 11 published by agent-day and the 29 TRADE proposals from the managed analyst
  (shadow mode).
- **Bars:** real 30m bars from `market_data_pti`.
- **Rules:** the same as `resolve-outcomes`.
  - A bar that touches both the stop and the target counts as a loss.
  - Stops exit at the bar's close, with a catastrophic stop at 2 × risk.
  - Positions still open at the 20-bar TTL are marked to market.
  - Costs: per-symbol spread and slippage.

Rows marked "open" ran past the last available bar and are marked to that bar's close. That covers 4 of
the published signals and 7 of the analyst's. This is **one trading day in one market regime**, so it
says nothing about long-run edge. It does expose mechanical problems.

| Variant | Source | Filled | Wins | Net R | R per trade |
|---|---|---|---|---|---|
| As issued | agent-day (11 signals) | 7 (3 invalid, 1 unfilled) | 0 | −4.70 | −0.67 |
| Hard stop at the planned level | agent-day | 7 | 0 | −4.13 | −0.59 |
| As issued | managed analyst (29) | 20 (9 unfilled) | 1 | −19.64 | −0.98 |
| Hard stop at the planned level | managed analyst | 20 | 1 | −15.91 | −0.80 |
| Target at 1R and hard stop | managed analyst | 20 | 2 | −13.18 | −0.66 |

**Costs:** 0.59R in total across agent-day's 7 trades, and 2.09R across the analyst's 20.

**Takeaways:**
1. **Nothing issued that day would have made money.** 38 of the 40 signals were shorts. US30, oil and BTC
   rallied from the 14:30 UTC US session open. No change to targets or stops would have rescued them, so
   direction was the problem. The edge gate needs 30 trades per segment before it can act. This is why it
   must be measured first, not tuned.
2. **Bar-close stops cost 0.2 to 1.1R more per loss than a hard stop.** The worst was a US30 short at −2.13R.
   Across the analyst's signals, a hard stop at the planned level would have saved 3.7R. Consider a hard
   stop, or a tighter catastrophic stop (1.25–1.5 × risk), and confirm with the replay.
3. **3 of 11 published signals were invalid orders.** Each was a SELL LIMIT below the last closed price, so
   a broker would reject it or fill it at once as a market order. agent-day should check that a limit is
   on the correct side of the last price before publishing.
4. **The analyst repeated one losing idea.** It proposed the same BTC short (entry about 44,880–45,010) every
   hour from 07:03 to 13:05. `analyst-outcome` marked 8 of those CANCELLED, but all 8 would have filled at
   14:30 and lost about 1.2–1.5R each. Labelling superseded proposals CANCELLED hides losses. Proposals
   need a per-symbol and direction cooldown, and should be graded with the same scorer as published
   signals.
5. **Several silver, US30 and oil bars that the replay needed were missing** (the Friday bars after
   17:30 UTC). `market_data_pti` is filled as a side effect of agent fetches, and agent-day stops at 17:31
   UTC. The scorer waits for those bars, which arrive at the next fetch, and only then scores the signal.
   A small market-data cron would make scoring timely.

Fixed while doing this: `replaySignals` validated limit orders against the close of the bar still forming
when the signal was created. That close was look-ahead and wrongly marked 8 signals INVALID. It now uses
the last closed bar, and skips the forming bar for fills. A regression test covers it.

## Gaps, ranked by effect on profit

Severity scale:
- **P0** means the numbers we use to make decisions are wrong.
- **P1** loses money once live.
- **P2** wastes edge or adds risk.

### Measurement (P0)

| # | Gap | Where | Status |
|---|---|---|---|
| M1 | The outcome scorer had four bugs. It read `entry_plan_json.type` instead of `order_type`, so limit orders were simulated as market orders. It checked the target before the stop. It booked every loss at −1R. It charged no costs. | `resolve-outcomes` | **Fixed**: the scorer now uses the backtest harness |
| M2 | Only APPROVED signals were scored. Signals later rejected or expired by revalidation, or by agent-sre, disappeared from the record, a form of survivorship bias. | `resolve-outcomes`, agent-sre | **Fixed**: every published signal is scored (`published_at`) |
| M3 | No per-setup or per-symbol track record, so no way to stop doing what loses. | schema | **Fixed**: `signal_segment_performance` view |
| M4 | The weekly post-mortem claimed "mathematically verified" results and a "strict 1:2 R/R". It mixed unfilled orders into the win rate. | `agent-post-mortem` | **Fixed**: it now reports expectancy, t-stat, costs and unfilled orders, with a past-performance notice |
| M5 | The backtest loader queried the `public` schema. | `packages/backtest/supabase-loader.ts` | **Fixed** |
| M6 | agent-day and agent-swing Phase 1 revalidation does three things wrong. It writes WON or LOST with a positive R on exits it judges itself. It marks filled limits as unfilled. It reads the forming bar. | `agent-day` Phase 1, `revalidation.ts` | Open. Its labels no longer feed the track record, but it should stop writing `r_multiple` |
| M7 | The backtest only runs toy rules, not the live LLM decision, and it is not a CI gate. | `packages/backtest` | Open. Replaying recorded signals is now the honest grader |
| M8 | Confidence scores (the threshold of 70) are uncalibrated. | agent-day prompt | Open. The weekly post-mortem now reports calibration (`packages/strategy/calibration.ts`). The mapping stays off until about 100 signals are scored and the owner opts in |

### Signal quality (P1)

| # | Gap | Where |
|---|---|---|
| S1 | **The R:R is manufactured.** If the structural target is too close, TP is pushed out to 1.55 × risk (`agent-day` around line 1830, `calculateInstitutionalTradingCentralLevels`). So the 1.50 desk check always passes. A 1.55R target that the market structure does not support has a lower hit rate. | `agent-day/index.ts:1830`, `indicators.ts` |
| S2 | The AI's chosen entry is thrown away. Levels are recalculated from `current_price` (around line 1975). | `agent-day/index.ts:1975` |
| S3 | Pattern, sweep, RSI and ATR are read from the **forming** bar. They can change before the bar closes. | `indicators.ts` (`getContextSnapshot`) |
| S4 | The reversal-candle gate checks pattern names the detector never produces, and it ignores direction. | agent-day candle gate |
| S5 | No costs were applied when signals were chosen. `netEdge` is imported but never used. | agent-day, agent-swing |
| S6 | The dead-market filter never fires. | agent-day |
| S7 | Swing trades are capped at about 5 days. The Thursday 16:00 and Friday freeze plus the Friday weekend defence force this. The anti-chasing filter (80-bar range, within 0.75% of a fib level) rejects good entries. Swing pending orders expire after 12 hours. | agent-swing |

### Execution and risk (P1, all before going live)

The fixes below are in `agent-trade` and the pure, tested guards in `packages/risk/execution-guards.ts`.
Live trading stays off; these change what happens once it is switched on.

| # | Gap | Where | Status |
|---|---|---|---|
| E0 | Real orders were sized from stored `portfolio_capital` (the agents assume $5,000), while the live Exness account had about $613. | agent-trade | **Fixed**: live orders size from min(stored capital, MetaApi `account-information` equity). If equity cannot be read, nothing is traded and an audit row is written. The agents keep $5,000 for signal validation. |
| E1 | **Stops are widened after the R:R check, and TP is never moved.** Widening comes from the pivot fallback (SL + 0.5 ATR), the spread buffer and the 1.25 ATR floor. A 1.55R plan becomes about 1.1R, and the position manager still measures R from the original stop. | `agent-trade` | **Fixed**: after every stop adjustment, net R:R to TP2 is checked again (`netRewardRisk`, `MIN_NET_RR` 1.5) and the execution is rejected below it. The sent stop is stored as `stop_plan_json.executed_stop` and the position manager measures R from it. The widening rules themselves are unchanged. |
| E2 | The kill switch defaults to **on** when the setting is missing. That is safe, but surprising. The risk check fails **open**. | `packages/core/settings.ts`, `agent-risk.ts` | **Fixed**: `auto_trading_enabled` reads as off when missing or unreadable (agent-trade and `packages/core/settings.ts`). agent-trade's risk queries reject the trade on error. Invalid user risk settings block that user. The aggregate-heat check and the AI risk check fail closed. |
| E3 | The daily-loss breaker uses balance, not equity. It is skipped when starting equity is null. | risk | **Fixed**: it compares equity (live: min(capital, broker equity)). A null starting equity is recorded first, and the user is blocked if that write fails. |
| E4 | There is no cap on total open risk at execution. | agent-trade | **Fixed**: open and pending legs plus the new trade must stay within 6% of equity (`MAX_OPEN_RISK_PCT`), per user and for the broker account. |
| E5 | The manual execute path has no claim check, so the same signal can be executed twice. | execute path | **Fixed**: manual execution refuses a signal that already has trade legs or is claimed and APPROVED/ACTIVE, and claims it with a compare-and-set on `execution_claimed_at`. |
| E6 | Sizing errors: <ul><li>clamping to the 0.01 minimum lot can push risk to 3%;</li><li>USDCHF and USDCAD point values are not divided by price;</li><li>CADJPY is missing from `ASSET_CONTRACT_SIZES`;</li><li>a "house money" risk increase;</li><li>the FOMC 1.5× multiplier is dead code.</li></ul> | `packages/risk` | **Fixed**: a trade whose minimum lot exceeds its risk budget is rejected (a high-confidence limit may still move its entry, as before), and the manual minimum-lot override is gone. The budget is never above the user's risk or 3%. CHF, CAD and JPY quotes are converted to dollars. CADJPY is added. House money can only lower risk. The FOMC multiplier is removed. |
| E7 | The EA's HFT_NATIVE trades bypass server limits. | EA | Open |

### Portfolio and correlation (P2)

| # | Gap |
|---|---|
| C1 | BTC sits in the USD basket, so a gold short blocks a BTC long (this happened on 19 Dec). |
| C2 | Correlation runs on a guessed side, before the AI picks the direction. |
| C3 | Averaging down is allowed, and closed WON signals still count in the conflict shield. |
| C4 | Four different risk budgets exist across functions, and no position size is stored on the signal. |

### Order validity and repetition (P1)

| # | Gap | Where |
|---|---|---|
| V1 | Limit orders can be published on the wrong side of the market. On 18 Dec, 3 of 11 published signals were SELL LIMITs below the last closed price. | agent-day level builder |
| V2 | The managed analyst re-proposes the same trade every hour, and `analyst-outcome` hides the superseded ones as CANCELLED even when they would have filled and lost. | analyst-mcp, analyst-outcome |
| V3 | Bars for non-crypto symbols are cached only while agents run (06:00–17:30 UTC on weekdays), so scoring lags until the next fetch. | `packages/execution` (`fetchPaperBars`) |

### Documentation (P2)

**Updated in this change.** Before the update, `docs/Multi Agent Architecture.md` was out of date:
- it gives the R:R floor as 1.70/1.75, but it is now 1.50;
- the cron schedules have changed;
- it describes a +0.35R breakeven, but the code moves to breakeven at 1R / TP1;
- it says agent-news queues PUBLISHED signals.

The README presented resolve-outcomes as grading "predictive accuracy". It now points here.

## What this change implements: evidence-gated signals

The practice with the most lasting effect on profit is to **measure every signal honestly, net of costs,
and stop publishing setups that reliably lose.** Removing losing segments raises expectancy directly.
The data also shows which of the P1 fixes above matter most.

1. **Honest live scoring** (`packages/backtest/live-scoring.ts`, `resolve-outcomes`).
   - Every published signal is replayed through the backtest harness, using the same rules described
     in `docs/Backtesting.md`.
   - **Results stored per signal:**
     - `gross_r`, `cost_r` and the net `r_multiple`;
     - fill time and price;
     - exit price and exit reason.
   - **Cost model:** a per-symbol table (`SYMBOL_COSTS`) charges each trade its round-trip spread plus
     slippage.
   - **Unfilled limit orders:** marked `EXPIRED` with no R, and only after their TTL has passed.
   - **Open live positions:** skipped.
   - A filled loss gets a short LLM reflection.
2. **Signal track record** (migration `invest_17`).
   - **New columns:**
     - `published_at`, set by a trigger when a signal becomes APPROVED and backfilled from history;
     - `edge_shadow`;
     - fill, exit and cost columns.
   - **New view:** `invest.signal_segment_performance`, grouped by source, symbol, timeframe, side and
     setup. It reports:
     - the number of trades;
     - expectancy;
     - standard deviation;
     - t-stat;
     - total R;
     - average cost.
   - The view is service-role only.
3. **Edge gate** (`packages/strategy/edge-gate.ts`, agent-day and agent-swing).
   - Before publishing, the agent reads the segment's record (source, symbol, timeframe, side).
   - **Under 30 trades:** the signal publishes (probation).
   - **Negative expectancy with t ≤ −1:** the signal is saved as `PENDING_APPROVAL` with
     `edge_shadow = true`, so it is not published or sent to Telegram. It is still scored, so a segment
     that recovers is re-enabled automatically.
   - **Manual runs:** bypass the gate.
   - **Since 20 Dec 2026 (evidence-first publishing):** after the Step 2 backtests found no edge in the
     agents' setups, the default is `SIGNAL_PUBLISH_MODE=evidence`. Only PROVEN segments (30+ scored
     trades, t ≥ 2) publish; every other signal is shadow-only. Setting `SIGNAL_PUBLISH_MODE=probation`
     restores the rule above, and adds `[UNPROVEN]` to every published signal that isn't proven. Shadow
     rows are also excluded from the landing page and the vault track record. Agent segments now need
     the full go-live gate to publish, and the daily trend rule has its own policy (next step 12).
4. **Honest weekly post-mortem.** It reports filled trades, unfilled orders, expectancy per trade, t-stat
   and total costs.
5. **agent-news fast path fixed.** Its insert used the column `source_agent`, which does not exist, so every
   insert failed. It also used BUY/SELL where the schema expects LONG/SHORT, and timeframe `M1`.

The thresholds (30 trades, t ≤ −1) are deliberately loose so the gate only acts on clear evidence. Tighten
them once segments have about 100 trades each.

## Step 1 implemented: signal discipline (December 2026)

These checks are in `packages/strategy/signal-discipline.ts` and run in agent-day for every
non-manual signal, whatever the LLM says:

| Fix | Gap | What changed |
|---|---|---|
| Structural targets, net R:R | S1, S5 | The 1.55 × risk target floor is gone, and the levels engine no longer moves Target 2 (`expandTarget = false`). After every entry adjustment, the signal needs **net R:R ≥ 1.5 after spread and slippage** (`netRewardRisk`), or it is rejected (`REJECTED_BY_NET_RR`). |
| Hard stops | 18 Dec what-if | Signals carry a hard stop at the planned level. `resolve-outcomes` scores with `INTRABAR` stops: a touch exits at the stop, a gap exits at the open. |
| Trend agreement | 18 Dec what-if | A signal needs the daily trend and an active 30m `*_TREND` in its direction (`trendDisagreement`). A `*_PULLBACK` (price moving against the structure) or CHOP is a stand-aside. This is checked before the LLM call, so it also saves tokens (`REJECTED_BY_SIGNAL_DISCIPLINE`). |
| Closed bars | S3 | The 30m, 4h and daily snapshots are built from closed bars (`closedBars`). The forming bar only supplies the live price. |
| Correct order type | V1 | The order type follows the side of the market (`orderTypeFor`), so a sell below the price is a SELL STOP, never a SELL LIMIT. |
| One idea per symbol and side | V2 | agent-day skips a symbol and side while an earlier signal is still live, and for 24 hours after a loss (`repeatBlock`). |
| Analyst | V2 | The analyst needs net R:R ≥ 1.5. Its cooldown per symbol and direction is 6 hours (intraday) or 72 hours (swing), and 24 hours after a loss (`proposalCooldown`). |

**Expect fewer signals.** Each rule removes setups that the 18 Dec data and the scorer show lose money. None
of this proves a positive edge: Step 2 (history backfill and per-setup backtests) has to do that.

**Not changed yet:**
- agent-swing keeps its own levels logic.
- agent-trade still widens stops when executing (E1) and manages positions on bar closes. Align both with
  hard stops before live trading.

## Step 2 results: setup backtests on MetaApi history (20 Dec 2026)

`backtest-research` runs on XAUUSD, XAGUSD, US30, UKOIL, USOIL, BTCUSD and ETHUSD. Hard stops, stop
first on ambiguous bars, SYMBOL_COSTS, rules fixed before the runs. The table shows the last 30% of each
file (out-of-sample), pooled across symbols.

| Timeframe (history) | Setup | Trades | Win rate | R per trade | t | PF |
|---|---|---|---|---|---|---|
| 30m (2 y) | best: S/R flip retest + trend | 725 | 38% | −0.05 | −1.1 | 0.92 |
| 30m (2 y) | random entries (baseline) | 1,000 | 38% | −0.16 | −4.1 | 0.76 |
| 30m (2 y) | liquidity sweep | 2,313 | 25% | −0.33 | −9.3 | 0.63 |
| 30m (2 y) | range fade | 1,305 | 26% | −0.31 | −6.8 | 0.65 |
| 1h (2 y) | best: trend pullback | 609 | 32% | −0.06 | −0.9 | 0.92 |
| 4h (6 y) | Donchian breakout + trend | 300 | 32% | +0.17 | 1.6 | 1.24 |
| 4h (6 y) | random entries (baseline) | 321 | 41% | 0.00 | 0.0 | 1.00 |
| **1d (up to 10 y)** | **Donchian breakout** | **108** | **46%** | **+0.57** | **3.2** | **2.06** |
| 1d (up to 10 y) | Donchian breakout + trend | 79 | 47% | +0.63 | 3.0 | 2.18 |
| 1d (up to 10 y) | random entries (baseline) | 100 | 33% | −0.24 | −2.1 | 0.64 |

No single setup × market run passed the gate (0 of 84 on 30m/1h, 0 of 48 on 4h, 0 of 56 daily).

What the runs show:

1. **Intraday setups have no edge after costs.** On 30m and 1h no setup beats random entries. Liquidity
   sweeps and range fades, the setups the agents cite most, lose more than random. Costs alone are 0.1 to
   0.35R per trade.
2. **Trend following on daily bars is the one candidate.** The 55-day Donchian breakout (2 ATR stop, 3R
   target) pools to +0.57R over 108 trades with t 3.2. That meets the headline gate numbers, but only
   pooled: no market has 100 trades.
3. **It is a metals and crypto result.** Out of sample, XAUUSD (+1.33R, t 2.9), XAGUSD, BTCUSD and ETHUSD
   are positive. US30, USOIL and UKOIL are flat to negative. The out-of-sample years (about 2023–2026)
   include the gold, silver and bitcoin bull runs, and the best walk-forward folds are the latest ones.
   This is the regime where trend following does best, so the result is likely to overstate what comes
   next.
4. **4h is weaker but has the same sign** (+0.17R with the trend filter; XAUUSD +0.70R, t 2.4, 44 trades).

**Follow-up on 21 markets (20 Dec 2026):** the same daily runs on 10 FX pairs, NAS100, SPX500, GER30,
JP225 and the original 7 markets (about 7 to 10 years each).

| Setup (daily, pooled) | Trades | Win rate | R per trade | t | PF |
|---|---|---|---|---|---|
| Donchian breakout + trend | 268 | 34% | +0.09 | 0.9 | 1.14 |
| Donchian breakout | 390 | 33% | +0.07 | 0.8 | 1.10 |
| random entries (baseline) | 328 | 34% | −0.15 | −2.3 | 0.77 |

With more markets the edge falls to +0.07R and is no longer statistically different from zero. It is
still about 0.2R better than random entries, but it does not pass the gate. FX is mostly negative
(GBPUSD, AUDUSD, NZDUSD, GBPJPY about −0.3R); the stock indices are mixed. The earlier +0.57R came from
gold, silver, BTC and ETH during their 2023–26 bull runs. So there is no tested setup to publish as a
trade signal yet. Trend following on gold and crypto alone is a hypothesis, picked after seeing the data,
that only fresh data can confirm.

Next for this candidate, before any live use:

- ~~test it on more markets~~ done above: across 21 markets it does not pass;
- run it in shadow (no orders) and score it with `live-scoring.ts`;
- retire the intraday fade and sweep setups as published signals, or label them clearly as unproven.

## Step 3 review: signals, trades and broker sync (20 Dec 2026)

**Data reviewed:** the 12 signals in `trade_opportunities`, the last 40 managed-analyst proposals, the last
20 rejections in `audit_log`, `shadow_ledger`, `user_trades` and the Exness account state.

**Broker sync.**
- `user_trades` is empty, so the platform has never executed a trade. That is expected: live trading is
  off and `invest-agent-trade` is unscheduled.
- The position manager runs every 5 minutes and found no open platform positions or pending orders.
  Exness reports free margin of $613.
- Gap: nothing compared the whole broker account with `user_trades`. Manual trades, or trades the
  platform lost track of, went unnoticed, and `exness-history-sync` returned early whenever nothing was
  open.

**Scored signals (all from 18 Dec, before Step 1).** 4 filled, all losses, −3.38R in total.

| Signal | R | What happened next |
|---|---|---|
| US30 short | −1.07 | Faded a range at 07:30, then the index rallied 900 points into the NY session. Wrong idea. |
| UKOIL long | −1.17 | Stop placed on the pivot (87.07). A wick to 86.96 stopped it, then price ran to 88.99, past TP2. Right idea, stop at an obvious level. |
| XAUUSD short | −0.03 | Ran to 0.9R, 1.1 short of TP1, then expired at breakeven. |
| XAGUSD short | −1.11 | Shorted an oversold market with a bullish divergence. Price closed above the stop. Wrong idea. |

**Root causes still open after Step 1.**
1. **Entries were solved, not chosen** (S2). Every published agent-day signal shows R:R 1.55 exactly,
   because the levels engine solved a limit price from the stop and target to reach the floor, even in
   honest mode. Six of 12 never filled.
2. **Correlated stacking.** Gold and silver shorts were issued together five times in eight hours.
   `repeatBlock` covers one symbol and side from one agent only.
3. **Expired signals counted as live.** Signals that have expired but are not scored yet (over a
   weekend, for example) blocked new ideas.
4. **Revalidation wrote its own R** (M6). Bar-close "LOST −1" and theoretical "WON" labels fed the
   agents' memory before the scorer ran.
5. **The managed analyst:** 8 filled, 1 win and 7 losses (−6.1R). Stops were too tight for 30m noise.
   This matches Step 2: intraday setups show no edge after costs.

**Rejections (ratings out of 10).**
- Signal discipline: 8.
- Pre-LLM filters: 7. They are fast and correct, but their messages are cryptic.
- AI rejections: 6. The reasoning is good, but a rejection is still labelled `[S-Tier] [NONE -> NONE]`,
  and one cited a "hawkish Fed" with no evidence for it.

`shadow_ledger` is never scored. Its only scorer is the `CRO_REPORT` mode of `agent-post-mortem`, which
has no cron job and ignores fills.

**Implemented in this change** (each item is industry practice):

| Fix | Practice | Where |
|---|---|---|
| A limit entry comes only from the model's structural level, on the passive side and within 1 ATR. Otherwise the entry stays at market and the net R:R check decides. | R:R is a filter, not a solver | `structuralLimitEntry`, honest mode of `calculateInstitutionalTradingCentralLevels`, agent-day |
| One live idea per symbol (either side, any agent), and per correlated group and side. Groups: metals, oil, US indices, EU indices and crypto. BTC is not a USD asset (C1). The check runs after the side is fixed (C2). | Concentration limits | `concentrationBlock`, agent-day pre-LLM gate |
| Only APPROVED, PENDING_APPROVAL or ACTIVE unscored signals count as live. | Correct state machine | `isLiveSignal`, `repeatBlock` |
| Revalidation no longer writes `r_multiple`. Agent memory reads scored outcomes only. | One source of truth for outcomes | agent-day Phase 1 and memory |
| Every sweep compares broker positions and orders with `user_trades` (GET only). A mismatch is logged as `BROKER_RECONCILIATION_MISMATCH` once per distinct set, and the summary is in every response. | Daily broker reconciliation | `reconcileBroker`, `exness-history-sync` |

**Follow-up done:** agent-swing now passes the model's structural entry and applies the same concentration limit before publishing.

**Changed separately:** agent-swing's levels (target expansion, the silver stop clamp, and entries
anchored to the account cap) are in their own PR.

**Recommended, not implemented**

These need live trading, more data or a decision first:
- E1 to E6, before go-live. In particular, size from **broker equity**: the default capital is $5,000,
  but the account shows $613 of free margin.
- Partial take-profit at TP1 with the stop moved to breakeven. This is a policy choice and would change
  how the track record is scored.
- Calibrating confidence once about 100 signals are scored.
- ~~Score `shadow_ledger` or retire it.~~ Retired: agent-day and agent-swing no longer write to it, and the table is kept for history. AI decisions that reach the desk are already stored in `trade_opportunities`, either scored or `REJECTED` with their levels.

## Recommended next steps, in order

1. ~~Remove TP manufacturing (S1)~~ Done in agent-day (Step 1 above). Compare segment expectancy before and
   after.
2. **Fix stop widening after the R:R check (E1)** before `invest-agent-trade` is ever scheduled.
3. ~~Use closed bars for indicators (S3)~~ Done in agent-day. Still to do: fix the reversal-candle names (S4).
4. **Stop revalidation from writing outcome labels (M6).** Keep its invalidation as an early exit only.
5. **Add safety limits before going live** (E2 to E5): make the risk check fail closed, use equity for the
   daily-loss breaker, add an open-risk cap and add a claim check on manual execution.
6. **Fix sizing (E6).**
7. **Correlation (C1, C2):** move BTC out of the USD basket and run the correlation check after the AI picks
   the side.
8. **Record setup type and size:** write `setup_type` on every insert so the gate can work per setup, and
   store the position size on the signal.
9. **Calibrate confidence** once about 100 signals are scored, and run a replay gate in CI on recorded
   signals.
10. ~~Hard stops, wrong-side limits (V1), analyst cooldown (V2)~~ Done. Still to do: grade analyst
    proposals with `live-scoring.ts`, and add a market-data cron (V3).
11. **Step 2 (done, see the results above):** `packages/backtest/setups.ts` writes the four setups the
    agents describe (trend pullback, S/R flip retest, range fade, liquidity sweep, plus trend-filtered
    variants) as fixed rules with structural stops and targets and the 1.5 net R:R floor. The
    `backtest-research` workflow downloads 1–2 years of MetaApi 30m and 1h history and runs every setup per
    symbol: hard stops, SYMBOL_COSTS, 70/30 in-/out-of-sample split, 4-fold walk-forward and a seeded
    random-entry baseline. Keep only setups that pass the go-live gate; Claude then filters and ranks those
    (Step 3).

12. **Publish the daily trend rule first (done, 20 Dec 2026).** `publishDecision` in
    `packages/strategy/edge-gate.ts` now picks a policy per segment:
    - LLM agents (agent-day 30m, the agent-news fast path, agent-swing): shadow until the segment's
      own live record passes the full go-live gate (100+ trades, ≥ 0.10R, t ≥ 2). The 30-trade
      PROVEN shortcut no longer publishes. The managed analyst only writes `analyst_proposals` and
      never publishes.
    - `rule-signals` (daily Donchian, `rule-donchian`, 1d): **shadow only for now** (owner decision,
      20 Dec 2026). The backtest-qualified list `RULE_TREND_SYMBOLS` is empty. Gold looked best out
      of sample (+1.33R, t 2.9, under 100 trades), but the 21-market follow-up drops the edge to
      +0.07R (t 0.9), so gold-only is a hypothesis that only fresh data can confirm. Every rule
      segment, gold included, publishes only once its own live record passes the go-live gate. The
      rule keeps running daily and is scored, so that record builds up.
    - A rule signal that would publish stays in shadow while another published idea is live on the
      same symbol, or on a correlated symbol in the same direction (`concentrationBlock`).
    - Published rule signals are `APPROVED` with an `[A-Tier] [RULE]` label, so Telegram sends them.
      `SIGNAL_PUBLISH_MODE=off` shadows everything.

Go live only once a segment passes the out-of-sample gate in `docs/Backtesting.md`: at least 100 trades,
expectancy of at least 0.10R and t ≥ 2. Past results do not guarantee future returns.
