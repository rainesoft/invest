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
| M8 | Confidence scores (the threshold of 70) are uncalibrated. | agent-day prompt | Open. Needs about 100 scored signals |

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

| # | Gap | Where |
|---|---|---|
| E1 | **Stops are widened after the R:R check, and TP is never moved.** Widening comes from the pivot fallback (SL + 0.5 ATR), the spread buffer and the 1.25 ATR floor. A 1.55R plan becomes about 1.1R, and the position manager still measures R from the original stop. | `agent-trade` |
| E2 | The kill switch defaults to **on** when the setting is missing. That is safe, but surprising. The risk check fails **open**. | `packages/core/settings.ts`, `agent-risk.ts` |
| E3 | The daily-loss breaker uses balance, not equity. It is skipped when starting equity is null. | risk |
| E4 | There is no cap on total open risk at execution. | agent-trade |
| E5 | The manual execute path has no claim check, so the same signal can be executed twice. | execute path |
| E6 | Sizing errors: <ul><li>clamping to the 0.01 minimum lot can push risk to 3%;</li><li>USDCHF and USDCAD point values are not divided by price;</li><li>CADJPY is missing from `ASSET_CONTRACT_SIZES`;</li><li>a "house money" risk increase;</li><li>the FOMC 1.5× multiplier is dead code.</li></ul> | `packages/risk` |
| E7 | The EA's HFT_NATIVE trades bypass server limits. | EA |

### Portfolio and correlation (P2)

| # | Gap |
|---|---|
| C1 | BTC sits in the USD basket, so a gold short blocks a BTC long (this happened on 19 Dec). |
| C2 | Correlation runs on a guessed side, before the AI picks the direction. |
| C3 | Averaging down is allowed, and closed WON signals still count in the conflict shield. |
| C4 | Four different risk budgets exist across functions, and no position size is stored on the signal. |

### Documentation (P2)

`docs/Multi Agent Architecture.md` is out of date:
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
4. **Honest weekly post-mortem.** It reports filled trades, unfilled orders, expectancy per trade, t-stat
   and total costs.
5. **agent-news fast path fixed.** Its insert used the column `source_agent`, which does not exist, so every
   insert failed. It also used BUY/SELL where the schema expects LONG/SHORT, and timeframe `M1`.

The thresholds (30 trades, t ≤ −1) are deliberately loose so the gate only acts on clear evidence. Tighten
them once segments have about 100 trades each.

## Recommended next steps, in order

1. **Remove TP manufacturing (S1).** Use the structural target and reject signals whose net R:R after costs
   is below 1.5. Compare segment expectancy before and after.
2. **Fix stop widening after the R:R check (E1)** before `invest-agent-trade` is ever scheduled.
3. **Use closed bars for indicators (S3)** and fix the reversal-candle names (S4).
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
10. **Update** `docs/Multi Agent Architecture.md`.

Go live only once a segment passes the out-of-sample gate in `docs/Backtesting.md`: at least 100 trades,
expectancy of at least 0.10R and t ≥ 2. Past results do not guarantee future returns.
