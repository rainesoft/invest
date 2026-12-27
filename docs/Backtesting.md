# Backtesting & the Go-Live Gate

No rule trades client money until it has passed the go-live gate on data it was not designed on.
This page explains the harness in `packages/backtest` and the statistics in `packages/risk/var.ts`.

## Why

Until now a strategy's first real test was live trading: outcomes were graded after the fact by
`resolve-outcomes` and the `scripts/evaluate_trades.py` / `rate_trades.py` scripts. Circuit breakers
limit the damage of a bad rule, but they cannot tell you whether a rule has an edge. The harness
answers that question before any money is at risk.

## What it does

```
history (market_data_pti, FIRST revision)          recorded signals (trade_opportunities)
          │                                                     │
          ▼                                                     ▼
 runBacktest / runInOutOfSample / walkForward          replaySignals
  - strategy sees bars up to the just-closed bar        - each signal fills from the first bar
    only (no look-ahead), orders fill next bar            that opens after created_at
  - same fill/exit rules as resolve-outcomes           - limits/stops are validated against the
                                                          last bar CLOSED at created_at
                                                        - same fill model and costs
          │                                                     │
          └──────────────────────────┬──────────────────────────┘
                                     ▼
                       performance()  →  evaluateGate()
                       expectancy, PF, DD, Sharpe,      out-of-sample checks + Monte Carlo
                       VaR/CVaR per trade and per day   at PAMM risk settings → PASS / FAIL
```

| File | Purpose |
|---|---|
| `types.ts` | `Bar`, `Signal`, `Strategy`, config and result types |
| `engine.ts` | Walk-forward engine, fill/exit model, in/out-of-sample split, walk-forward folds |
| `metrics.ts` | Expectancy (with standard error and t-stat), profit factor, drawdown, Sharpe/Sortino, VaR/CVaR |
| `gate.ts` | Go-live criteria, Monte Carlo of out-of-sample trades, PAMM tier assessment, markdown report |
| `replay.ts` | Grade recorded agent signals with the same model |
| `data.ts` | Clean bars from `market_data_pti` rows (revision policy) or CSV (generic and MT5 exports) |
| `strategies.ts` | Example rules (`sma-cross` baseline, `random` null hypothesis) and the CLI registry |
| `snapshot.ts` | Lets a rule use the live `getContextSnapshot` (pivots, FVGs, order blocks, VWAP, …). Deno only |
| `supabase-loader.ts` | Read-only loaders for bars and recorded signals. Deno only |
| `cli.ts` | Command line entry point; exits 1 when the gate fails |

## Usage

```bash
# Test a rule (in-sample 70% / out-of-sample 30%) with realistic costs
deno run -A packages/backtest/cli.ts --strategy sma-cross --symbol XAUUSD --timeframe 30m \
  --spread 0.30 --slippage-bps 1 --risk 0.02

# Grade what the live agents actually sent
deno run -A packages/backtest/cli.ts --replay --symbol XAUUSD --timeframe 30m --from 2026-06-01 \
  --statuses WON,LOST,EXPIRED --spread 0.30

# Offline, from an MT5 export
deno run -A packages/backtest/cli.ts --csv data/XAUUSD_M30.csv --symbol XAUUSD --strategy sma-cross --md out/report.md
```

Crypto trades every day: pass `--periods 365` so Sharpe is annualised correctly.
Supabase access is read-only and uses `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.

## Setup research on long history

The live cache holds only days of 30m bars, too few for the gate. The `backtest-research` workflow
(Actions → backtest-research → Run workflow) downloads 1–2 years of candles from MetaApi with the
repository's `META_API_TOKEN` / `META_API_ACCOUNT_ID` secrets, then backtests every rule in
`packages/backtest/setups.ts` on every symbol and timeframe:

- hard stops (INTRABAR), stop first when a bar touches both levels, `SYMBOL_COSTS`, 20-bar TTL, 2% risk;
- first 70% of bars in-sample, last 30% graded by the go-live gate, plus a 4-fold walk-forward;
- a seeded random-entry baseline with the same costs, which every setup must clearly beat;
- results pooled per setup across symbols, and per market.

The report appears in the run summary and as the `backtest-research` artifact (with the CSVs).
Nothing is written to the database unless `upsert_bars` is ticked; that inserts only missing bars
into `invest.market_data_pti` and never changes existing rows.

Locally, with the same variables set in your shell:

```bash
node --experimental-strip-types scripts/research/fetch-history.ts --symbols XAUUSD --timeframes 30m --years 2 --out data/history
node --experimental-strip-types scripts/research/run-setups.ts --data data/history --out out/research
```

The setup parameters were fixed before the first run. Changing them after reading out-of-sample
results turns that period into in-sample data: re-test on fresh data instead.

### Research log

**2026-12-23: forex majors, 30m and 1h** ([run 51287161417](https://github.com/rainesoft/invest/actions/runs/51287161417)).
EURUSD, GBPUSD, USDJPY, AUDUSD, USDCHF, USDCAD and NZDUSD, 2 years (about 24,860 bars of 30m and
12,430 of 1h per symbol), no bars upserted. Run to test whether a pullback entry could trade the
markets the live trend-agreement rule stands aside from.

- **Passed the gate: 0 of 112** setup × market runs.
- `trend-pullback`, pooled out of sample: 30m 784 trades, 30% won, −0.33R, t −5.0, PF 0.67;
  1h 472 trades, 32% won, −0.14R, t −1.7, PF 0.83. Worse than random entries on 30m (−0.28R),
  slightly better on 1h (−0.17R), negative on every major except AUDUSD/USDCAD 1h, none significant.
- Costs dominate: random entries lose 0.17–0.28R a trade, and the cost per trade is 0.35–0.5R on
  30m and about 0.25R on 1h, because forex stops are small next to the spread.
- Best pooled result: `donchian-breakout+trend` 1h, 351 trades, +0.006R, t 0.06 (break-even).
  Single-market positives (for example USDCAD 1h `donchian-breakout+trend` +0.29R, t 1.2, 54
  trades) are small samples out of 112 runs and are not evidence of an edge.

Conclusion: no setup in `setups.ts` has an edge on 30m or 1h forex after costs. Do not add a
pullback entry to the live agents; the trend-agreement stand-asides are correct. The pullback rule
the agents would need (stall at SMA20 or the 23.6% retracement) differs from `trend-pullback`, but
tuning it after reading these results would make this period in-sample. Longer timeframes, where
cost is a smaller share of the stop, are the next thing to test, on fresh data.

**2026-12-23: forex majors, 4h and 1d** ([run 51289765305](https://github.com/rainesoft/invest/actions/runs/51289765305)).
Same seven majors, 8 years (2018-12-26 to 2026-12-23: 10,293 bars of 4h and 2,495 of 1d per
symbol), no bars upserted, setups unchanged. "Fresh" here means timeframes no rule had been graded
on: `fetch-history.ts` only downloads the most recent N years, so the out-of-sample 30% (about 2.4
years) overlaps the out-of-sample period of the 30m/1h run above.

- **Passed the gate: 0 of 112** setup × market runs.
- Costs shrink with the timeframe: median cost 0.10R a trade on 4h and 0.04R on 1d (0.35–0.5R on
  30m). Random entries: −0.03R on 4h (break-even), −0.10R on 1d.
- Every setup is negative pooled and none beats random. `trend-pullback`: 4h 525 trades, −0.17R,
  t −2.3; 1d 126 trades, −0.13R, t −1.0. The least bad is `range-fade` 4h (−0.06R).
- 19 of 112 single-market runs are positive, about what chance gives; the best t is 1.7, and most
  have too few trades (EURUSD 1d `sr-flip-retest+trend`: 13).
- Daily forex stops (120–280 pips, $12–28 at 0.01 lot) would not fit a $583 account at 1% risk
  even with an edge.

Conclusion: no setup in `setups.ts` has an edge on the forex majors at 30m, 1h, 4h or 1d. Low
cost alone does not make these rules work. A new idea needs its own pre-registered test before it
goes near live trading.

**2026-12-27: pre-registration, `pullback-confirmed` and `quiet-reversion` (forex majors, 30m and 1h).**
Written into `setups.ts` before any run, with fixed parameters, to test two ideas that differ from
the 23 Dec rules in the ways that run pointed to (costs dominated):

- `pullback-confirmed`: 50/200 EMA trend; a pullback of at least 1 ATR from the 20-bar extreme that
  touches the 20 EMA within 6 bars; a signal bar that closes beyond the previous bar's extreme on
  the trend side of the 20 EMA. Stop 0.25 ATR beyond the pullback extreme and at least 1 ATR away;
  target 2R.
- `quiet-reversion`: efficiency ratio < 0.2 over 48 bars and ATR in the lowest third of the last
  200 bars; previous close outside the 48-bar mean ± 2 sd, signal bar closes back inside against
  it. Stop 0.25 ATR beyond the 3-bar extreme; target the 48-bar mean.
- Both skip a bar when the spread is over 10% of the ATR, and keep the 1.5 net R:R floor.

Pass mark, also fixed now: the existing go-live gate on the pooled out-of-sample trades, and a
clear win over the random baseline. Caveat: `fetch-history.ts` downloads the most recent 2 years,
so this out-of-sample period overlaps the 23 Dec run's. These rules were not tuned on it, but a
pass would still need a live shadow record before going near real money.

**2026-12-27: results, `pullback-confirmed` and `quiet-reversion`** ([run 52121460161](https://github.com/rainesoft/invest/actions/runs/52121460161)).
Same seven majors, 2 years of 30m and 1h, no bars upserted, rules exactly as pre-registered above.

- **Passed the gate: 0 of 140** setup × market runs (the two new rules: 0 of 28).
- `pullback-confirmed` 30m: 77 out-of-sample trades, 43% won, +0.002R, t 0.02, PF 1.00. Break-even
  after costs and 0.25R a trade better than random entries (−0.25R), but too few trades and no
  edge. The spread filter removes most 30m forex bars, which is why it trades so rarely.
- `pullback-confirmed` 1h: 163 trades, 29% won, −0.32R, t −4.8, PF 0.41. Worse than random (−0.16R).
- `quiet-reversion`: 1 out-of-sample trade on 1h and none on 30m. The quiet-regime filters and the
  1.5 net R:R floor (target = the mean) almost never agree, so the idea cannot be judged as written.

Conclusion: neither rule has an edge, and neither goes to a live shadow. Six rule families have now
failed on 30m/1h forex at retail costs. The one hint, `pullback-confirmed` 30m beating random by
0.25R, must not be tuned on this data: a variant needs fresh data, i.e. months of live bars.

**2026-12-23: crypto and metals, 30m to 1d** ([30m/1h run 51291846254](https://github.com/rainesoft/invest/actions/runs/51291846254), [4h/1d run 51291858100](https://github.com/rainesoft/invest/actions/runs/51291858100)).
XAUUSD, XAGUSD, BTCUSD and ETHUSD; 30m and 1h on 2 years, 4h and 1d on 8 years (2018-12-26 to
2026-12-23); no bars upserted, setups unchanged.

- **Passed the gate: 0 of 64** on 30m/1h and **0 of 64** on 4h/1d.
- 30m/1h: every setup is negative pooled (best `donchian-breakout+trend` 1h −0.03R). Costs are
  lower than on forex (median 0.13R a trade on 30m, 0.10R on 1h), so the rules themselves lack an
  edge here. `trend-pullback` 30m: 692 trades, −0.36R, t −6.0.
- 4h/1d: `donchian-breakout+trend`, pooled out of sample: 4h 218 trades, 37% won, +0.34R, t 2.7,
  PF 1.52; 1d 47 trades, 55% won, +1.00R, t 3.6, PF 3.30. Random entries: 4h −0.05R, 1d −0.09R.
  Positive on all four symbols on both timeframes, and positive in sample on most of them.
- Why it is not yet evidence enough: it fails the gate on trade count (9–85 out-of-sample trades a
  market, 100 needed); the out-of-sample period (about mid-2024 to 2026) held strong trends in
  gold, silver and crypto, the regime a breakout rule does best in; and 128 runs were tested.
- Account fit at 0.01 lot with today's ATR (stop 2 ATR, cap $5.83 at 1% of $583): ETH 4h $0.79 and
  1d $1.85 fit; BTC ($23 / $52), XAU ($52 / $158) and XAG ($63 / $184) do not.

Conclusion: `donchian-breakout+trend` on 4h/1d for metals and crypto is the only candidate so far.
Next step: run it unchanged as a shadow signal (recorded and scored, never traded) to collect
genuinely out-of-sample trades before any live use.
It runs as `rule-signals` with `{"timeframe":"4h"}` (source `rule-donchian-4h`, cron
`invest-rule-signals-4h`), always in shadow. On this history, the live 499-bar window and the full
history give the same signal on over 99% of bars, never the opposite side. Its live record is
`signal_segment_performance` where `source = 'rule-donchian-4h'`.

## Writing a rule

A rule is a pure function of the bars it is shown:

```ts
import type { Strategy } from "./types.ts";
import { snapshotStrategy } from "./snapshot.ts";

// Uses the same snapshot as agent-day: buy pullbacks to a bullish FVG midpoint above the pivot.
export const fvgPullback: Strategy = snapshotStrategy((s) => {
  const atr = s.atr_14;
  const fvg = s.bullish_fvg_50pct;
  if (!atr || !fvg || s.htf_pivot === undefined) return null;
  if (s.current_price > s.htf_pivot && fvg < s.current_price) {
    return { side: "LONG", entryType: "LIMIT", entry: fvg, stop: fvg - 1.5 * atr, takeProfit: fvg + 2.6 * atr, setup: "FVG_PULLBACK" };
  }
  return null;
});
```

Register it in `STRATEGIES` and run the CLI. Set `config.lookback = 300` to match the 300 bars
agent-day fetches.

**Discipline that keeps the out-of-sample test honest:** design and tune on the in-sample period only.
Every time you look at out-of-sample results and change the rule, that period stops being
out-of-sample. Use `walkForward` folds or fresh data for the next test.

## Fill and exit model

Shared with `resolve-outcomes`, so backtests and live grading agree:

- Decisions are made at a bar's close; orders fill from the next bar. Market orders fill at the next open.
- Limits fill when touched, at the better of the open and the limit; stops at the worse.
- Take-profit is a limit: a wick touch exits at the target (or at the open if price gapped through it).
- **Bar-close stop** (default): exit only when a bar *closes* beyond the stop, plus a catastrophic intrabar
  stop at 2 × initial risk beyond the stop. `--stop-mode INTRABAR` exits on any touch instead.
- 20-bar time-to-live for pending and open setups.

`resolve-outcomes` now grades every published signal with this harness
(`packages/backtest/live-scoring.ts`), using the conservative defaults: `--same-bar WORST`, hard stops at the
planned level (`--stop-mode INTRABAR`; a gap exits at the open), mark-to-market at the TTL, `INVALID` on gaps,
and per-symbol round-trip spread plus slippage (`SYMBOL_COSTS`). Each signal stores `gross_r`, `cost_r`
and the net `r_multiple`. Limit orders that never fill are `EXPIRED` with no R and are not counted as
trades. Per-segment results are in the `invest.signal_segment_performance` view.

### Managed-exit score (comparison only, off by default)

`exitPolicy: { kind: "PARTIAL_BREAKEVEN", fraction: 0.5 }` closes half the position at TP1
(`take_profit_json.tp1`) and moves the stop on the rest to the fill price. The rest exits at the final
target, the breakeven stop (always intrabar) or the TTL. Before TP1 the normal rules apply. On the bar
that reaches TP1, a touch of the entry stops the rest at breakeven (stop first, as `WORST`), and a limit
fill bar cannot also bank TP1. Costs are charged on both legs pro rata. Signals without a usable TP1
(missing, or not between the fill and the target) score as a single exit. The default policy is the
single exit, so the published `r_multiple` and `status` do not change (a snapshot test pins this).

`resolve-outcomes` stores the managed result in `managed_r` and `managed_exit_reason` only when
`SCORE_MANAGED_EXIT=true`. Apply migration `invest_19_managed_exit_score` first: the function writes
those columns when the variable is on. To compare on recorded signals (read-only):

```bash
deno run -A packages/backtest/cli.ts --replay --compare-managed --symbol XAUUSD --timeframe 30m
```

On a synthetic zero-edge random walk (2,091 XAUUSD-cost trades, TP1 at 1R and target at 2R), the
managed policy raised the win rate from 39% to 47% and cut the R standard deviation from 1.54 to 1.33.
Mean R fell from −0.09R to −0.13R, mostly because of the stop-first rule on the TP1 bar. A partial exit
does not create an edge. Decide on recorded signals, not on this.

### Confidence calibration (reporting only)

`packages/strategy/calibration.ts` buckets scored signals by stated confidence (<50, 50–69, 70–84,
85–100). For each bucket it reports the win rate, mean R and Brier score, plus a Brier skill score
against always guessing the average. `calibratedConfidence` maps a raw confidence to its bucket's win
rate, shrunk toward the overall win rate with a beta prior worth 20 trades. It returns the raw value
until 100 signals are scored. The weekly `agent-post-mortem` CRO report shows the table. No signal
decision uses it yet.

Known remaining difference: agent-day's own Phase 1 revalidation still sets the catastrophic stop at
2 × ATR and writes its own outcome labels. See [Gap Analysis](Gap%20Analysis.md).

## The go-live gate

Evaluated on **out-of-sample** trades. Defaults (override per run or in code):

| Check | Default | Why |
|---|---|---|
| Out-of-sample trades | ≥ 100 | fewer trades cannot distinguish edge from luck |
| Expectancy after costs | ≥ 0.10R | the edge must survive spread and slippage |
| Expectancy t-stat | ≥ 2 | expectancy at least two standard errors above zero |
| Profit factor | ≥ 1.2 | gross wins / gross losses |
| Max drawdown | ≤ 15% | the `$500` preset's all-time breaker |
| 99% daily CVaR | ≤ 5% | average loss on the worst 1% of days vs the daily breaker |
| Out-of-sample / in-sample expectancy | ≥ 50% | catches overfitting |
| P(drawdown ≥ 15%) over 200 trades | ≤ 5% | Monte Carlo at 2% risk per trade |
| P(daily loss ≥ 5%) over 200 trades | ≤ 10% | Monte Carlo daily breaker |

The report also shows, for each PAMM preset in `PAMM Risk Management.md` §5.2, the probability of
tripping that preset's breakers. See the statistical basis section in that document.

## Testing the harness

```bash
node --test packages/risk/*.test.ts packages/backtest/*.test.ts   # Node >= 22.18
deno test packages/risk packages/backtest                          # Deno
```

The tests pin down the fill model case by case, prove the strategy never sees future bars, and run an
end-to-end check that random entries on a random walk lose their costs and fail the gate.
