# Multi-Agent AI Trading Architecture
## RaineInvest — Optimum Agent Council Design (Enhanced with Trading Central Methodology)

---

## The Core Architecture

The RaineInvest automated trading system operates via a highly decoupled, multi-agent council. Rather than one monolithic AI making impulsive decisions, we employ specialized agents that handle distinct layers of the trade lifecycle (Macro Sentiment, Technical Confluence, Risk & Execution, and Position Management). 

The agents communicate exclusively through a shared intelligence layer (the `trade_opportunities`, `market_context`, and `user_trades` tables). No agent places a trade directly in the broker without the consensus of the council.

### Zero-Latency MT5 VPS Execution
The actual trade execution and data pushing is handled by the **Zero-Latency MT5 VPS Execution Architecture**, which serves as the primary source of truth (with MetaAPI acting as a failover). 
- **Master EA Setup:** The `RaineInvestEA` is designed as a "Master" Expert Advisor. Even though it is attached to only 1 chart (e.g. `XAUUSD`), it autonomously loops through the entire MT5 Market Watch list. It pushes real-time data to `market_data_pti` and executes pending signals for all symbols. Having it on just 1 chart is the correct and most efficient setup to prevent duplicate executions and minimize CPU load.

---

## The Trading Central Institutional Technical Framework

Our technical intelligence engine ([`packages/strategy/indicators.ts`](file:///Users/quagrained/workspace/raine/invest/packages/strategy/indicators.ts)) incorporates the institutional analysis and decision-making framework of **Trading Central**:

### 1. Chartist Trend & Geometric Pattern Engine
- **Trend Channels & Trendlines (`detectTrendChannels`):** Uses swing fractals and linear regression across 40 bars to identify parallel support and resistance channels (`ASCENDING_CHANNEL`, `DESCENDING_CHANNEL`, `HORIZONTAL_CHANNEL`) and tracks price position relative to boundaries (`UPPER_BOUNDARY`, `LOWER_BOUNDARY`, `MID_CHANNEL`).
- **Geometric Reversal & Consolidation Patterns (`detectGeometricPatterns`):** Algorithmically identifies classical structural formations:
  - *Triangles:* Ascending Triangles (flat resistance + rising lows), Descending Triangles (flat support + falling highs), Symmetrical Triangles (converging slopes).
  - *Wedges:* Rising Wedges (bearish exhaustion), Falling Wedges (bullish exhaustion).
  - *Multi-Peak Formations:* Double Tops & Double Bottoms with exact neckline detection and measured move projection targets.
  - *Complex Reversals:* Head & Shoulders Top and Inverse Head & Shoulders Bottom with shoulder symmetry and neckline breakout targets.
  - *Consolidations:* Rectangle Ranges with bound support/resistance.

### 2. Dual Indicator Divergence Engine (RSI + MACD)
- **RSI Divergences (`detectDivergence`):**
  - *Regular Bullish:* Price prints Lower Low (LL) while RSI(14) prints Higher Low (HL) $\rightarrow$ Institutional exhaustion of selling pressure.
  - *Regular Bearish:* Price prints Higher High (HH) while RSI(14) prints Lower High (LH) $\rightarrow$ Institutional exhaustion of buying momentum.
  - *Hidden Divergences:* Identifies trend pullbacks for high-probability continuation entries.
- **MACD Divergences (`detectMacdDivergence`):** Detects momentum exhaustion and continuation across the MACD histogram.

### 3. Extended Japanese Candlestick Suite
In addition to Engulfing, Morning/Evening Stars, and Rejection Pinbars, our recognition engine now evaluates:
- *Piercing Line* (Bullish reversal from low open closing past prior candle midpoint)
- *Dark Cloud Cover* (Bearish reversal from high open closing below prior candle midpoint)
- *Bullish & Bearish Harami* (Inside-bar compression signaling directional turns)
- *Doji Indecision* (Zero-body candles at structural boundaries)

### 4. Opening & Weekend Price Gaps (`detectPriceGaps`)
Identifies unfilled Weekend and Session Opening Gaps ($\ge 0.15\%$). Unfilled gaps serve as high-probability institutional liquidity magnets and primary Take Profit targets (TP1).

### 5. 3-Point Fibonacci Projections & Retracements (`calculateFibonacciProjections`)
In addition to 2-point Fibonacci Retracements ($23.6\% - 78.6\%$) and 2-point Extensions ($127.2\% - 261.8\%$), our engine computes **3-point Fibonacci Expansions/Projections** ($\text{Swing A} \rightarrow \text{Swing B} \text{ projected from Retracement Point C}$):
$$\text{Bullish Target} = C + \text{Ratio} \times (B - A)$$
$$\text{Bearish Target} = C - \text{Ratio} \times (A - B)$$
Ratios evaluated: $61.8\%$, $100.0\%$ (Measured Move / Wave C equality), $127.2\%$, $161.8\%$ (Extended Wave 3), $200.0\%$, and $261.8\%$.

### 6. Risk/Reward Standard (net $\ge 1:1.50$ on Target 2)
- agent-day requires at least **1:1.50 R:R to Target 2 after spread and slippage** (`netRewardRisk` in `packages/strategy/signal-discipline.ts`), checked after every entry adjustment.
- **Structural target only:** Target 2 is the AI's structural level and is never pushed out to pass the check. Before December 2026 it was extended to 1.55 × risk.
- **Adaptive limit entry:** if the market price gives too little R:R, a pullback limit at the structural level is used when it is within one ATR of the price; otherwise the setup is rejected.

### 7. Bar-Close Invalidation & Dual-Layer Stop Protection
- **Hard stop (signals and scoring):** a published signal's stop is a hard stop at the planned level, and `resolve-outcomes` scores it that way.
- **Bar-close management (agent-trade, legacy):** agent-trade still closes on a confirmed bar close beyond the pivot. It must be aligned with the hard stop before live trading is turned on.
- **Catastrophic Emergency Stop:** A hard MT5 broker-side stop ($2.0\times$ ATR behind the Pivot) safeguards the account against black swan gap events.
- **Cost of bar-close stops:** a loss exits at the bar's close, not at the stop. Scoring the 18 Dec 2026 signals put stopped-out losses at −1.2R to −2.1R after costs, against −1R for a hard stop. See [Gap Analysis](Gap%20Analysis.md).

### 8. 20-Period Anticipation Horizon (Time-to-Live Engine)
Technical setups maintain peak predictive power up to **20 periods**:
- **Intraday (30m):** Horizon = $20 \times 30\text{m} = \mathbf{10\text{ Hours}}$.
- **Daily Swing (1D):** Horizon = $20 \times 1\text{D} = \mathbf{20\text{ Trading Days (480 Hours)}}$.
- Limit orders unfilled after 20 bars are automatically expired. Positions open after 20 bars with at least +0.5R profit are tightened to breakeven.

### 9. Bifurcated Contingent Alternative Scenario Auto-Execution
Every analysis populates `market_context` with both the **Preferred Scenario** and the **Contingent Alternative Scenario**. If a trade experiences a confirmed candle close beyond the Pivot Point, [`agent-trade`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade) immediately closes the position and autonomously stages the inverted Alternative Scenario trade with zero execution lag.

### 10. Multi-Agent Consensus & Sibling Conflict Shield
To prevent multi-sleeve cross-desk cannibalization (e.g. `agent-day` shorting an asset while `agent-swing` buys it, or opposing concurrent bets on correlated equity indices like `US30` and `SPX500`), the council enforces:
- **Sibling Agent Conflict Shield (4h Window):** No agent may generate an opposing directional setup on the same symbol or correlated asset cluster within 4 hours.
- **2-Hour Symbol Generation Debounce:** Prevents burst flooding by locking an asset from repeated generation for 2 hours once an approved/pending setup is created.
- **Zero-Token Pre-Prompt Geometric Gate:** Evaluates candidate entry, stop, and structural target hurdles in pure TypeScript. If R:R < 1.50, the setup is discarded without calling the LLM.
- **Price Extension / Anti-Chasing Filter:** Discards candidate setups if $>40\%$ of the projected impulse move has elapsed without a pullback into discount/premium.
- **Account-Aware Dynamic Maximum Stop Bounds:** Caps stop loss distances to $2.0\%$ of equity at minimum broker lot (0.01 lot), protecting accounts from outsized asset contract sizes.

---

## The Agent Council Pipeline

### 1. `agent-news` (Fundamental Intelligence)
*The Macro Scout.*
- **Timeframe:** Real-time (Scrapes live news via Tavily / Forex Factory / Financial RSS)
- **Schedule (Cron):** `invest-agent-news`, every hour at :55 (`55 * * * *`)
- **Role:** It monitors global financial news, central bank statements (Fed, ECB, BOJ), and economic events. Calculates sentiment and macro confidence scores.
- **Action:** Stores scored headlines for the technical agents and sends Telegram alerts marked "News alert only, not a trade signal". Its MACRO_RULES fast path can insert a `trade_opportunities` row with `source = 'agent-news'`. That path never inserted successfully before December 2026, because it wrote a column that doesn't exist.

### 2. `agent-day` (Intraday Scalper & Momentum Trader)
*The Day Trader.*
- **Timeframe:** 30m / 5m (Intraday pivot setups, VWAP Value Areas, and 20-bar 10h horizons)
- **Schedule (Cron):**
  - `invest-agent-day`: `1,31 6-17 * * 1-5` (weekdays, every 30 minutes from 06:01 to 17:31 UTC).
  - Crypto only:
    - `invest-agent-day-crypto`: `1 0-5,18-23 * * 1-5`.
    - `invest-agent-day-crypto-saturday`: `1 */2 * * 6`.
    - `invest-agent-day-crypto-weekend`: `1 18-23 * * 0`.
  - A managed Claude analyst runs in shadow mode alongside it and writes only to `analyst_proposals`.
- **Coverage Universe:** Focused exclusively on the **Pareto 80/20 High-Conviction Universe**: Crypto (`BTCUSD`, `ETHUSD`), Precious Metals (`XAUUSD`, `XAGUSD`), Energy Commodities (`USOIL`, `UKOIL`), and Prime Equity Index (`US30`). Low-alpha, high-spread-friction Forex pairs (`EURUSD`, `GBPUSD`, `AUDUSD`, etc.) are permanently bypassed to eliminate churn and negative carry.
- **Role:** Evaluates fast intraday opportunities based on Session VWAP bands, POC/VAH/VAL, RSI/MACD divergences, chart patterns, and HTF Pivot Regimes.
- **Actions:** 
  - **Signal discipline** (`packages/strategy/signal-discipline.ts`):
    - indicators come from closed bars;
    - the daily trend and an active 30m trend must agree with the side;
    - one live idea per symbol and side, with a 24-hour cooldown after a loss;
    - the structural target is never moved;
    - the order type follows the side of the market;
    - net R:R after costs must be at least 1.5.
  - Applies the **edge gate** before publishing. By default (`SIGNAL_PUBLISH_MODE=evidence`) a signal is published only when its segment (source, symbol, timeframe, side) passes the go-live gate: at least 100 scored trades, expectancy ≥ 0.10R and t ≥ 2. (The daily trend rule in `rule-signals` has its own policy; see `publishDecision` and Gap Analysis next step 12.) `SIGNAL_PUBLISH_MODE=off` shadows everything. Every other signal is held in shadow (`edge_shadow`): stored and scored, not broadcast or executed. With `SIGNAL_PUBLISH_MODE=probation`, segments with fewer than 30 trades publish with an `[UNPROVEN]` label, and only reliably negative ones (t ≤ −1) are shadowed.
  - Enforces 20-bar (10h) Anticipation Horizon TTL.
  - Governs stop losses on confirmed 30m bar closes.
  - **Runner Handoff:** If an `agent-day` scalp reaches +2.0R, it autonomously moves Stop Loss to Breakeven and transfers ownership to `agent-swing`.

### 3. `agent-swing` (Technical Confluence & Macro Fibonacci Desk)
*The Swing Trader.*
- **Timeframe:** 4H / 1D (Fibonacci structures, Liquidity Sweeps, 20-day 480h horizons)
- **Schedule (Cron), UTC:**

  | Job | Schedule |
  |---|---|
  | `invest-agent-swing-crypto` | 00:05 and 12:05 daily |
  | Commodities | 07:27 weekdays (London); 22:26 Sun–Thu (close) |
  | Indices | 14:35 weekdays (New York); 22:29 Sun–Thu (close) |
  | FX majors | 07:17 weekdays; 22:20 Sun–Thu |
  | FX crosses | 07:22 weekdays; 22:23 Sun–Thu |
  | Stocks | 14:45 weekdays |
- **Coverage Universe:** Focused strictly on the **Pareto 80/20 Basket**: `BTCUSD`, `ETHUSD`, `XAUUSD`, `XAGUSD`, `USOIL`, `UKOIL`, and `US30`.
- **Role:** Maps dominant swing ranges, Fibonacci retracements (23.6% to 78.6%) and extensions (127.2% to 200%), trend channels, geometric reversal patterns, and multi-timeframe Fib alignment.
- **Actions:** 
  - Consumes pending news from `agent-news` (+20 confluence boost on alignment; -30 penalty on conflict).
  - Enforces the 1:1.50 R:R desk check to Target 2 and applies the same edge gate as agent-day.
  - Publishes daily macro prime setups and bifurcated scenario trees (Preferred + Alternative Flip) into `market_context`.

### 4. `agent-trade` (Unified Chief Risk Officer & Execution Desk)
*The Chief Risk Officer (CRO) & Execution Desk.*
- **Schedule (Cron):**
  - `invest-agent-trade` is **deliberately unscheduled**: live trading is off.
  - `invest-position-manager` runs every 5 minutes.
  - `invest-weekend-defense` runs Friday 20:30 UTC.
- **Role:** The unified execution hub and risk guardian. Enforces portfolio-level risk limits, contract multiplier capital caps ($150 on $1,500 base), calculates individualized PAMM lots, executes orders, and actively manages all live and pending trades.
- **Actions:** 
  - **Multi-Agent Confluence:** Applies a 3.0x conviction multiplier when multiple agents agree, or a 0.5x penalty when contradicting.
  - **Correlation & Solvency Gates:** Blocks conflicting positions and validates Treasury Solvency $\ge 1.0$.
  - **PAMM Lot Allocation:** Dynamically calculates per-user lot sizes based on `user_risk_settings` and aggregates them into a consolidated master order.
  - **Breakeven and trailing stop ladder** (as coded in `agent-trade`, with R measured from the initial stop):

    | Trigger | Stop moves to |
    |---|---|
    | +1.0R or Target 1 touch | Breakeven, plus a friction buffer |
    | +1.5R | Locks +0.5R |
    | +2.0R | Locks +1.0R |
    | +3.0R | Locks +2.0R |
    | Runner legs | A chandelier trail | Companion Scale-Out: when the `QUICK_EXIT` leg cashes out at Target 1, MT5 EA (`RaineInvestEA.mq5`) locks the companion `RUNNER` at Breakeven in 0ms locally, synchronizing `trade_opportunities.stop_plan_json`.
  - **Bar-Close Pivot Invalidation:** Closes positions when confirmed bar closes beyond the structural pivot.
  - **20-Bar Horizon TTL Invalidation:** Automatically cancels unfilled limit orders and tightens stagnant positions to Breakeven after 20 bars.
  - **Broker Retry Worker, 24h Asset EOD Protection & Weekend Defense:** Manages exponential backoff retries. 4:00 PM NY EOD liquidation strictly applies to cash-settled equities/index futures; 24-hour assets (Forex/Crypto) are protected from premature dumps (stop moved to Breakeven if profitable, otherwise allowed to run to target/stop). Sweeps losing exposure before Friday market close.
  - **Simultaneous Execution & Flash-Fill Defense:** Enforces max 3 concurrent resting pending setups, 8% aggregate committed heat budget, sliding 60s fill velocity circuit breaker (`VELOCITY_LOCKOUT`), MT5 dynamic spread filtering, pre-flight margin level gates ($\ge 300\%$), and 250ms staggered queue execution.

### 5. `agent-treasury` (Treasury Desk & Solvency Engine)
*The Fund Comptroller.*
- **Schedule:** Automated Periodic Snapshots, Webhooks & On-Demand Sync.
- **Role:** Calculates aggregate Solvency Ratio (Assets / Liabilities), syncs Exness master equity, clears customer deposits, and executes broker PAMM internal transfers.

### 6. `agent-post-mortem` (Intelligence & CRO Weekly Analytics)
*The Post-Mortem Auditor & Brand Amplifier.*
- **Schedule:** Weekly Cron / Executive Invocation.
- **Role:** Reports the week's scored signals: filled trades, unfilled orders, expectancy per trade net of costs, t-stat and total costs. It then triggers the configured LLM (`AI_PROVIDER`, Claude by default) for institutional CRO risk reflection, and pushes performance reports to Telegram.

### 6b. `resolve-outcomes` (Signal Scoring)
*The Grader.*
- **Schedule (Cron):** `invest-resolve-outcomes`, every 10 minutes.
- **Role:** Scores every published or shadowed signal once with the backtest harness (`packages/backtest/live-scoring.ts`).
  - **Fill model:** limits fill on touch, and only after the signal was created.
  - **Same-bar rule:** a bar that touches both the stop and the target counts as a loss.
  - **Exits:** hard stops at the planned level (a gap exits at the open); mark-to-market at the 20-bar TTL.
  - **Costs:** per-symbol spread and slippage, charged in R.
  - **Stored per signal:** `gross_r`, `cost_r` and the net `r_multiple`.
  - **Unfilled orders:** EXPIRED with no R.
- **Track record:** `invest.signal_segment_performance` (service role only) aggregates expectancy and t-stat per segment. The edge gate in agent-day and agent-swing reads it.

### 7. `agent-sre` (Site Reliability Engineer & Autonomous Watchdog)
*The Autonomous SRE Watchdog.*
- **Schedule (Cron):** Every Hour at `:15` (`15 * * * *`).
- **Role:** Inspects 8 critical subsystem probes (Cron health, HTTP network errors, Agent crashes, Trade desyncs, MT5 VPS heartbeats, Candle freshness, Treasury solvency, Broker error codes). Auto-heals desynced trades, reconciles net PnL opportunity grading, and enforces the emergency global circuit breaker (`GLOBAL_ABORT`).

---

## Signal Lifecycle Flow

```mermaid
graph TD
    A[agent-news <br> Hourly :55] -->|Scrapes Macro & News| B(News context <br> + Telegram alerts)
    C[agent-swing <br> London / NY / close] -->|Fibonacci, Channels & Patterns| D{Trading Central Technical Confluence}
    B -->|Pending Macro Sentiment| D
    D -->|Target 2 R:R ≥ 1.50 + edge gate| E(trade_opportunities <br> status: APPROVED)
    D -->|Segment reliably losing| S(PENDING_APPROVAL <br> edge_shadow)
    D -->|Fails Confluence / Guardrails| F(trade_opportunities <br> status: REJECTED/EXPIRED)
    
    J[agent-day <br> Every 30m, 06:01-17:31 UTC] -->|Intraday Pivots, VWAP & Divergences| E
    J -.->|+2.0R Runner Handoff| C
    
    E -->|Approved Signal & 20-Bar TTL| G[agent-trade <br> Execution Desk]
    G -->|PAMM Lot Calculation & Sizing| H[(Exness Master / MT5 VPS)]
    
    G -->|action: MANAGE_POSITIONS <br> Bar-Close Stops & Trailing Ladders| H
    G -->|action: EXECUTE_PENDING <br> 20-Bar TTL Expiration| H
    G -->|action: PROCESS_RETRIES| H
    G -->|action: WEEKEND_DEFENSE| H
    
    SRE[agent-sre <br> Every 1H :15] -.->|8-Point Diagnostic Watchdog| G
    TREASURY[agent-treasury] -.->|Solvency Gate ≥ 1.0| G
    POSTMORTEM[agent-post-mortem] -.->|Weekly CRO Intelligence| G
    E --> R[resolve-outcomes <br> Every 10m]
    S --> R
    R -->|Net R per signal| V[(signal_segment_performance)]
    V -.->|Edge gate| D
    V -.->|Edge gate| J
```

---

## Configuration and Secrets

GitHub is the single source of truth for configuration.

| Kind | Stored in | Examples |
|---|---|---|
| Secrets (keys, tokens, passwords) | GitHub repo **Secrets** | `ANTHROPIC_API_KEY`, `META_API_TOKEN`, `TELEGRAM_BOT_TOKEN`, the legacy service_role key |
| Non-secret config | GitHub repo **Variables** | `AI_PROVIDER`, `CLAUDE_MODEL`, `SIGNAL_PUBLISH_MODE`, `EXECUTE_TIERS`, `SCOUT_DRY_RUN` |

Flow: GitHub Secrets/Variables → `deploy-functions` workflow → Supabase function secrets and Vault (`invest_*`), and the web deploy → Vercel. The workflow reads config as `${{ vars.X || secrets.X }}`, so a Variable wins and an older secret still works. Empty values are skipped, so a setting is switched off with an explicit value (`EXECUTE_TIERS=none`, `SIGNAL_PUBLISH_MODE=off`), not by deleting it. Nothing is set by hand in the Supabase dashboard; a change goes live by re-running the deploy.

Database switches that change at runtime (`invest.system_settings.auto_trading_enabled`, per-user `user_risk_settings`) live in the database, not GitHub.

## Why This Architecture Wins

The single biggest edge of institutional trading desks over retail traders is their **structured disagreement process and rigorous risk/reward discipline**. 
By integrating Trading Central's 20-period horizon decay, bar-close stop management, structural channel/pattern recognition, a 1:1.50 Target 2 R:R floor, and a cost-aware track record that decides what gets published, RaineInvest aims to avoid sentiment whipsaws and wick stop-outs. Whether it has an edge is decided by the scored track record, not by design. See [Gap Analysis](Gap%20Analysis.md) and [Backtesting](Backtesting.md).

> ⚠️ *This is a live system design blueprint. All automated trading involves risk. Maintain human oversight of all automated algorithms.*

