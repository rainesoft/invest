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
  - same fill/exit rules as resolve-outcomes           - same fill model and costs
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

Same as `resolve-outcomes`, so backtests and live grading agree:

- Decisions are made at a bar's close; orders fill from the next bar. Market orders fill at the next open.
- Limits fill when touched, at the better of the open and the limit; stops at the worse.
- Take-profit is a limit: a wick touch exits at the target (or at the open if price gapped through it).
- **Bar-close stop** (default): exit only when a bar *closes* beyond the stop, plus a catastrophic intrabar
  stop at 2 × initial risk beyond the stop. `--stop-mode INTRABAR` exits on any touch instead.
- 20-bar time-to-live for pending and open setups.

Deliberate differences, all configurable, that remove optimism:

| Situation | resolve-outcomes today | Harness default |
|---|---|---|
| One bar touches the target and an intrabar stop level | counts as WON | counts as LOST (`--same-bar WORST`); `BEST` reproduces live |
| Limit/stop fills intrabar and the same bar touches the target | can count as WON | target only counts from the next bar |
| Bar-close stop exits beyond the stop | records −1R | records the actual loss (e.g. −1.2R) |
| Catastrophic stop hit | records −1R | records the actual loss (−3R) |
| Setup open at TTL | `EXPIRED`, 0R | closed at the next open and marked to market |
| Gap through stop/target before fill | may activate | `INVALID` (a broker would reject the levels) |
| Costs | none | round-trip spread + slippage, charged in R |

These differences mean live win rates recorded by `resolve-outcomes` overstate performance. Consider
aligning `resolve-outcomes` with the harness. Also note that agent-day's own revalidation sets the
catastrophic stop at 2 × ATR, while resolve-outcomes uses 2 × risk: one of them should change.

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
