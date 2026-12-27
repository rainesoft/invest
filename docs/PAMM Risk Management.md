# PAMM Risk Management & Capital Calibration Guide
## RaineInvest — Institutional Sizing & Gating Architecture

---

## 1. Overview: The Dual-Layer Risk Architecture

RaineInvest operates a **hybrid multi-tenant PAMM (Percent Allocation Management Module)**. To balance institutional pooling efficiency with individualized investor safety, risk is partitioned into two distinct control layers:

```mermaid
flowchart TD
    subgraph Global Layer ["System Settings Level (system_settings)"]
        G1[Treasury Solvency Ratio]
        G2[Trading Asset Whitelist]
        G3[Macro Event Multipliers e.g., FOMC Window]
        G4[Global House Money PHM Floor]
    end

    subgraph User Layer ["User Settings Level (user_risk_settings)"]
        U1[Portfolio Capital Basis]
        U2[Risk Per Trade %]
        U3[Global Heat Cap %]
        U4[Max Drawdown Circuit Breaker %]
        U5[Daily Loss Limiter %]
        U6[Personal High-Water Mark]
        U7[Max Lot Ceiling]
    end

    subgraph Execution ["PAMM Execution Desk (agent-trade)"]
        E1[AI Trade Signal Approved]
        E2[Per-User Risk & Lot Sizing]
        E3[Personal Breaker & Blowout Validation]
        E4[Consolidated Master Volume Aggregation]
        E5[Zero-Latency VPS / MT5 Master Execution]
        E6[Proportional Ledger Attribution user_trades]
    end

    G1 --> E3
    G3 --> E2
    U1 --> E2
    U2 --> E2
    U3 --> E3
    U4 --> E3
    U5 --> E3
    U6 --> E3
    U7 --> E3

    E1 --> E2
    E2 --> E3
    E3 --> E4
    E4 --> E5
    E5 --> E6
```

---

## 2. User Settings Level (`user_risk_settings`)

Each investor or vault participant has an independent record in the `user_risk_settings` table. These parameters isolate each account's risk appetite:

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `portfolio_capital` | `numeric` | `10000` | The exact dollar capital basis allocated to the PAMM pool. |
| `risk_per_trade_pct` | `numeric` | `0.02` (2%) | Target risk fraction per single setup (clamped between `0.001` and `0.20`). |
| `max_portfolio_heat_pct` | `numeric` | `0.08` (8%) | Maximum cumulative exposure across all concurrent open positions. |
| `max_drawdown_pct` | `numeric` | `0.15` (15%) | All-time drawdown threshold relative to the user's High-Water Mark. |
| `max_daily_drawdown_pct` | `numeric` | `0.05` (5%) | Maximum intraday loss threshold relative to the 5 PM NY baseline equity. |
| `high_water_mark_equity` | `numeric` | `0` | Tracks peak equity. Resetting updates baseline to current capital. |
| `daily_starting_equity` | `numeric` | `0` | Snapshot of capital at 5:00 PM NY reset cycle. |

**Master account: manual trades are outside the drawdown limits.** The owner also trades the master
broker account by hand. `portfolio_capital` follows the broker balance, but `exness-history-sync`
moves `high_water_mark_equity` and `daily_starting_equity` by the result of every deal on a position
the platform did not open, and by every deposit, withdrawal or other balance operation
(`packages/risk/drawdown-baseline.ts`, cursor in `system_settings.drawdown_ledger_cursor`). Only the
agents' own trades count as drawdown or a new high. `agent-trade` sizes and checks the limits on broker
equity without the floating P&L of manual positions; the account-wide open-risk cap still uses raw
equity. If deals or positions cannot be read, the sync waits for the next sweep and `agent-trade` uses
raw equity, so a failed read never loosens a limit.
| `max_volume_per_trade` | `numeric` | `0.05` | Hard lot speed limit on physical trade volume per position. |
| `max_spread_points` | `numeric` | `50` | Maximum allowable broker spread before aborting order dispatch. |
| `auto_trade_enabled` | `boolean` | `true` | Enables/pauses automated PAMM routing for this user. |
| `is_live_execution_enabled`| `boolean` | `true` | Routes trades to live broker (vs. paper trading sandbox). |

---

## 3. System Settings Level (`system_settings`)

Platform-wide safety and macro rules apply globally across all accounts before individual allocations are evaluated:

| Key | Description & Mechanism |
| :--- | :--- |
| `treasury_status` | **Broker Solvency Lockout**: Evaluates `solvency_ratio` (Master Broker free margin vs aggregate user wallet liabilities). If `solvency_ratio < 1.0` or `is_solvent = false`, all automated execution is instantly blocked. |
| `trading_symbols` | **Asset Whitelist**: Array of active instruments approved for AI trade scanning. Calibrated to the high-conviction Pareto 80/20 universe: `BTCUSD`, `ETHUSD`, `XAUUSD`, `XAGUSD`, `USOIL`, `UKOIL`, `US30` (Forex pairs deactivated to eliminate negative-alpha churn and fee drag). |
| `fomc_window_active` | **Macro Volatility Multiplier**: When central bank/rate events are active (±90 min pre-event / 6h post-event), applies a `1.5x` sizing factor while respecting all hard safety caps. |
| `phm_settings` | **Pyramiding with House Money (PHM)**: Escalates risk dynamically when a user's balance surpasses a predefined profit floor, locking in the floor equity. |

---

## 4. PAMM Lot Sizing Math & Calibration

### 4.1 The Core Sizing Formula
For each active user in the PAMM, the allocated position volume is computed as:

$$\text{Risk Amount (\USD)} = \text{portfolio\_capital} \times \text{risk\_per\_trade\_pct} \times M_{\text{confluence}} \times M_{\text{tier}} \times M_{\text{prob}} \times M_{\text{fomc}}$$

$$\text{Points At Risk} = |\text{Entry Price} - \text{Stop Loss}|$$

$$\text{Calculated Volume (Lots)} = \frac{\text{Risk Amount}}{\text{Points At Risk} \times \text{Point Value per Lot}}$$

### 4.2 Sizing Modifiers
* **Multi-Agent Confluence ($M_{\text{confluence}}$)**: `1.25x` institutional cap for multi-agent alignment within a 4-hour window (prevents single-trade over-allocation); `0.5x` for counter-trend/opposing signals.
* **Signal Tier ($M_{\text{tier}}$)**: `1.0x` for S-Tier / A-Tier; `0.5x` for B-Tier (autopilot defaults to S/A tiers only).
* **Calibrated Probability ($M_{\text{prob}}$)**: `0.75x` if $P(\text{win}) < 50\%$; `0.50x` (with runner leg disabled) if $P(\text{win}) < 45\%$.
* **FOMC Macro Expansion ($M_{\text{fomc}}$)**: `1.5x` during high-impact rate catalyst regimes.

---

## 5. Capital Calibration: Working with the 0.01 MT5 Minimum Lot

MetaTrader 5 enforces a strict minimum order volume of **0.01 lots**. On small accounts, the fixed pip value of 0.01 lots creates a lower boundary on dollar risk.

### 5.1 $500 Account Calibration Matrix

| Asset | Contract Size | Typical SL | 0.01 Lot Risk | Optimal Risk Setting | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **EURUSD / GBPUSD** | 100,000 | 20 – 30 pips | **$2.00 – $3.00** | `0.02` (2% = $10) | Sized at ~0.03 – 0.04 lots cleanly. |
| **XAUUSD (Gold)** | 100 oz | $4.00 – $7.00 | **$4.00 – $7.00** | `0.02` (2% = $10) | Sized at 0.01 – 0.02 lots without rounding. |
| **BTCUSD (Crypto)** | 1 BTC | $500 – $800 | **$5.00 – $8.00** | `0.02` (2% = $10) | Executes at exactly 0.01 lot. |
| **UKOIL (Crude)** | 1,000 bbl | $0.50 – $0.80 | **$5.00 – $8.00** | `0.02` (2% = $10) | Executes at exactly 0.01 lot. |

### 5.2 Recommended Presets by Account Size

```
┌───────────────────────────┬─────────────────────────┬─────────────────────────┬─────────────────────────┐
│ Metric                    │ $500 Account            │ $2,500 Account          │ $10,000+ Account        │
├───────────────────────────┼─────────────────────────┼─────────────────────────┼─────────────────────────┤
│ Portfolio Capital         │ 500                     │ 2500                    │ 10000                   │
│ Risk Per Trade (%)        │ 0.020 (2.0%)            │ 0.015 (1.5%)            │ 0.010 (1.0%)            │
│ Target Dollar Risk        │ $10.00 / trade          │ $37.50 / trade          │ $100.00 / trade         │
│ Global Portfolio Heat     │ 0.08 (8.0%)             │ 0.06 (6.0%)             │ 0.05 (5.0%)             │
│ Max Drawdown Breaker      │ 0.15 (15.0%)            │ 0.10 (10.0%)            │ 0.08 (8.0%)             │
│ Daily Drawdown Limiter    │ 0.05 (5.0%)             │ 0.04 (4.0%)             │ 0.03 (3.0%)             │
│ Max Volume (Lot Cap)      │ 0.05 Lots               │ 0.25 Lots               │ 1.00 Lots               │
└───────────────────────────┴─────────────────────────┴─────────────────────────┴─────────────────────────┘
```

---

## 6. Circuit Breakers & Blowout Protection

1. **All-Time Max Drawdown Breaker**:
   $$\text{Current Capital} < \text{High-Water Mark} \times (1 - \text{max\_drawdown\_pct})$$
   When breached, the user's volume allocation is set to `0` until manually reset via Vault Settings.
2. **Daily Drawdown Breaker (Prop Firm Protection)**:
   $$\text{Current Capital} < \text{Daily Starting Equity} \times (1 - \text{max\_daily\_drawdown\_pct})$$
   Pauses new allocations until the automated 5:00 PM NY reset cycle.
3. **10% Account Blowout Hard Floor**:
   If a high-volatility stop loss distance would cause even a minimum 0.01 lot position to risk $> 10\%$ of the user's capital, the order is **automatically rejected** to prevent margin calls.
4. **Master Volume Aggregation**:
   $$\text{totalMasterVolume} = \sum_{u \in \text{Qualified Users}} \text{volume}_u$$
   The single consolidated `totalMasterVolume` is sent to the MT5 Master EA / MetaAPI. If `totalMasterVolume <= 0`, trade execution is bypassed.
5. **Macro Factor (USD) Currency Basket Budgeting**:
   Aggregates net directional risk across USD-quoted pairs (`EURUSD`, `GBPUSD`, `AUDUSD`, `NZDUSD`, `XAUUSD`, `XAGUSD`, `BTCUSD`, `USDJPY`, `USDCHF`, `USDCAD`). Enforces a strict **2.0% maximum net directional risk** across the entire USD basket to eliminate unhedged currency factor cascades.
6. **12-Hour Asset Stop-Loss Cooldown**:
   When a position is stopped out in loss (`LOST`), new entries for that symbol in the same direction are locked out for **12 hours** to eliminate revenge trading and knife-catching during adverse momentum markdowns.
7. **Execution Idempotency & Single-Asset Exposure Cap**:
   Orders for the same symbol cannot be executed within 2 minutes of each other, and total active committed risk on any single asset cannot exceed **2.0% of portfolio capital** across all legs.
8. **Dynamic ATR Liquidity Sweep Buffers**:
   Stop losses on pivot-based setups are buffered by $\ge 0.50 \times \text{ATR}_{14}$ beyond the pivot point to absorb institutional liquidity sweeps, with lot sizing scaled down proportionally.

---

## 7. The Stop-Loss Execution & Post-Stop Lifecycle

When an active position reaches its stop loss in the live market, the system executes an automated, multi-step containment and learning sequence:

```mermaid
flowchart TD
    A[Market Breaches Stop Loss] --> B[MT5 / VPS EA Executes Market Close]
    B --> C[Broker History Sync - exness-history-sync / vps-history]
    C --> D[Mark user_trades Status = 'LOST']
    D --> E[Deduct Realized Loss from user_risk_settings.portfolio_capital]
    E --> F{Check Circuit Breakers}
    F -->|Daily Loss >= 5%| G[Daily Drawdown Breaker Engaged - Paused until 5PM NY]
    F -->|All-Time DD >= 10-15%| H[All-Time Max Drawdown Lockout - Permanent Halt]
    D --> I[Trigger 4-Hour Asset Cooldown]
    D --> J[Trigger AI Post-Mortem Feedback Loop LLM]
```

### 7.1 Detailed Lifecycle Stages

1. **Broker Execution (Zero-Latency Local Close)**:
   The Stop Loss resides natively on the MT5 broker terminal as a hard order. When price touches the stop, the broker executes the closing fill immediately, eliminating server round-trip latency.
2. **Ledger & Capital Attribution (`exness-history-sync` / `vps-history`)**:
   - The sync worker detects the `DEAL_ENTRY_OUT` closing deal.
   - The corresponding `user_trades` record is updated to `status = 'LOST'`, recording the exact `profit_usd`, `close_price`, and `closed_at` timestamp.
   - The realized loss is debited from `user_risk_settings.portfolio_capital`.
   - The parent `trade_opportunities` record is reconciled to `LOST` with its final negative R-multiple.
3. **Consecutive Stop-Loss Quarantine Cooldown (`agent-risk.ts`)**:
   - Any stopped-out symbol enters a mandatory **4-hour quarantine cooldown**.
   - `validateGlobalSignal` blocks any new signal generation for that symbol if a loss occurred within the last 4 hours (`gte("closed_at", fourHoursAgo)`), preventing knife-catching or revenge trading during volatile regimes.
4. **AI Post-Mortem Feedback Loop (`resolve-outcomes` / `agent-post-mortem`)**:
   - For every trade closing with `LOST` status, the system passes the last 10 candles prior to the stop loss to an LLM evaluator (the configured `AI_PROVIDER`, Claude by default).
   - The model diagnoses whether the failure was technical noise, premature entry, or structural invalidation, and appends a reflection summary to `trade_opportunities.ai_summary` to calibrate future signal filters.

---

## 8. Multi-Tiered Defense & Guardrail Inventory

The platform employs a **3-Tier Defense Architecture** to safeguard pooled and individual capital against cascading losses:

### Layer 1: Pre-Execution & Signal Guards (Gating & Sizing)

| Guard | Code Reference | Description & Mechanism |
| :--- | :--- | :--- |
| **Base/Quote Currency Conflict Guard** | [`packages/strategy/agent-risk.ts`](file:///Users/quagrained/workspace/raine/invest/packages/strategy/agent-risk.ts#L38-L200) | Decomposes forex and commodities into individual base/quote currency exposures. Blocks new orders that propose opposing directional exposure against heavily-aligned active currency clusters ($|\text{Net Exposure}| \ge 2$). |
| **Dynamic Correlation Limits** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L1641-L1680) | Categorizes assets into correlation groups (`USD`, `EQUITY_INDICES`, `PRECIOUS_METALS`, `ENERGY`). Blocks opposing trades on correlated pairs and reduces sizing by $50\%$ ($0.5\times$) if correlated exposure already exists. |
| **10% Account Blowout Protection** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L1845-L1878) | If a single position's stop loss distance would risk $>10\%$ of user capital at minimum lot (0.01), the order is either pulled deeper into structural discount limits or rejected outright. |
| **Global Heat Cap** | [`packages/strategy/agent-risk.ts`](file:///Users/quagrained/workspace/raine/invest/packages/strategy/agent-risk.ts#L171-L209) | Blocks new orders if cumulative open risk across all active trades exceeds `max_portfolio_heat_pct` (default **8%**). |
| **Dynamic ATR Stop Floor & Spread Buffers** | [`supabase/functions/agent-swing/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-swing/index.ts) | Enforces minimum stop distances ($\ge 1.10\times\text{ATR}$ for day trades, $\ge 1.0\times\text{Daily ATR}$ for swing trades) plus asset-specific spread buffers to eliminate noise and spread hunting. |
| **Time of Day Kill Zone Filter** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L1308-L1320) | Blocks automated intraday execution during low-volume Asian sessions (22:00–06:00 UTC), bypassed only for macro swing setups. |
| **Order Flow & Volume Surge Guard** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L1500-L1526) | Rejects breakout orders if tick volume is anemic ($<0.70\times-0.80\times$ baseline volume ratio). |
| **Treasury Solvency Lockout** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L1688-L1698) | Blocks all trade routing if Master Broker free margin is insufficient to cover aggregate customer liabilities (`solvency_ratio < 1.0`). |

### Layer 2: Active Intra-Trade Protection (Position Management)

| Guard | Code Reference | Description & Mechanism |
| :--- | :--- | :--- |
| **Dynamic Trailing Ladder** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L1160-L1204) | • **$\ge +0.35\text{R}$ Move or TP1 Touch**: Moves SL to **Friction-Buffered Break-Even** (+ spread + commissions).<br>• **$\ge +1.00\text{R}$ Move**: Locks in **$+0.50\text{R}$**.<br>• **$\ge +2.00\text{R}$ Move**: Locks in **$+1.00\text{R}$**.<br>• **$\ge +3.00\text{R}$ Move**: Locks in **$+2.00\text{R}$**.<br>• **Runner Leg**: Continually trailed at $1.5\times\text{ATR}$. |
| **Companion Breakeven Lock** | [`RaineInvestEA.mq5`](file:///Users/quagrained/workspace/raine/invest/packages/mql5-bridge/RaineInvestEA.mq5) & [`vps-history`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/vps-history/index.ts) | When the companion `QUICK_EXIT` leg cashes out at Target 1, MT5 autonomously moves the remaining `RUNNER` SL to friction-buffered Break-Even locally in 0ms, and synchronizes `trade_opportunities.stop_plan_json`. |
| **AI Auto-Eject / Invalidation** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L316-L374) | If an opposing high-conviction macro signal appears or setup status degrades, the `Position Manager` closes the open position before the stop-loss level is reached. |
| **20-Bar Horizon Decay (TTL)** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L1195-L1202) | If a position lingers for 20 candles without reaching target, stops are tightened to Break-Even to eliminate stagnant risk. |
| **End-of-Day Scalp Liquidation** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L1101-L1120) | Automatically liquidates cash-settled equities and index scalps at 4:00 PM NY time. 24-hour assets (Forex/Crypto) are protected from premature market dumping; if profitable, stop is advanced to Breakeven, otherwise allowed to run to target/stop. |
| **Weekend Defense Sweep** | [`supabase/functions/agent-trade/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-trade/index.ts#L377-L489) | Sweeps and closes all losing positions before Friday close and moves all profitable trades to Break-Even. |

### Layer 3: Account & Platform-Level Circuit Breakers

1. **Daily Drawdown Circuit Breaker (`max_daily_drawdown_pct = 5%`)**:
   - If cumulative intraday losses reach **5%** of daily starting equity, the execution desk immediately blocks all new order allocations across all symbols until the 5:00 PM NY daily reset cycle.
2. **All-Time Max Drawdown Breaker (`max_drawdown_pct = 10% - 15%`)**:
   - If total capital drops below $\text{High-Water Mark} \times (1 - \text{max\_drawdown\_pct})$, a complete automated execution freeze engages for that user account until manual review/re-activation.
3. **SRE Autonomous Kill Switch / Global Abort (`agent-sre`)**:
   - [`supabase/functions/agent-sre/index.ts`](file:///Users/quagrained/workspace/raine/invest/supabase/functions/agent-sre/index.ts#L100-L114) monitors system telemetry hourly and maintains an emergency `GLOBAL_ABORT` protocol that pauses `auto_trading_enabled` across the entire platform if anomalous execution errors or broker desyncs occur.

---

## 9. Worst-Case Cascade Simulation: All Live Trades Hit Stop Loss

In a scenario where **all currently open live trades simultaneously hit their full initial stop losses** without any prior trailing stop or breakeven activation:

1. **Gross Capital Impact**:
   - Realized dollar losses are deducted proportionally from user wallets in `user_risk_settings`.
   - On a sample $1,500 account with 18 open positions (total gross open risk ~$653), maximum draw would be capped at the sum of individual stop losses.
2. **Immediate Circuit Breaker Triggering**:
   - The **Daily Drawdown Breaker (5%)** trips after the first $75 in losses, halting any new trade execution for the remainder of the day.
   - The **All-Time Max Drawdown Breaker (10%)** trips once drawdown exceeds $150 from High-Water Mark ($1,350 capital floor), locking out further automated risk entirely.
3. **Quarantine & Recovery**:
   - All stopped-out assets enter a **4-hour cooldown quarantine** in `agent-risk.ts`.
   - LLM post-mortems are generated for every failure, analyzing candle structure and market condition to calibrate subsequent algorithmic entries.

---

## 10. Simultaneous Pending Trade Execution Risk Mitigation (5-Pillar Framework)

To completely eliminate the risk of margin wipeouts, dollar heat spikes, flash liquidity voids, and broker context lockups during high-volatility events, RaineInvest enforces a **5-Pillar Simultaneous Execution Defense System**:

```mermaid
graph TD
    A[Signal / Pending Setup Generated] --> B{Pillar 1: Max 3 Pending & Committed Heat <= 8%}
    B -->|Passed| C{Pillar 2: Velocity Breaker <2 Fills / 60s}
    B -->|Cap Breached| R1[Reject Signal / Queue]
    
    C -->|Normal Velocity| D[vps-poll Dispatch to MT5 EA]
    C -->|>= 2 Fills in 60s| R2[Trip 15m VELOCITY_LOCKOUT + Telegram Alert]
    
    D --> E{Pillar 3: Live Spread Threshold Gate}
    E -->|Spread Normal| F{Pillar 4: Margin Level >= 300% & Free Margin Gate}
    E -->|Spread Blown Out| R3[Abort OrderSend + Callback SPREAD_TOO_WIDE]
    
    F -->|Margin Healthy| G[Pillar 5: Staggered Queue Execution +250ms]
    F -->|Margin < 300%| R4[Reject MARGIN_LEVEL_BELOW_300]
    
    G --> H[MT5 Broker Order Execution]
    H --> I[vps-callback Updates Execution Velocity Tracker]
```

### 10.1 Pillar 1: Aggregate Committed Portfolio Heat Cap & Max 3 Pending Ceiling
* **Resting Order Concurrency Limit (`validateConcurrentPendingCap`)**: Caps the total number of simultaneous resting pending setups across the entire platform at **3 orders max**. Rejects new setups if 3 are already pending fill.
* **Aggregate Committed Heat Budget (`validateAggregateCommittedHeat`)**:
  $$\text{Committed Risk} = \sum_{\text{status} \in \{\text{OPEN, PENDING, VPS\_PENDING, VPS\_PROCESSING}\}} \text{risk\_amount}$$
  Enforces that $(\text{Committed Risk} + \text{Proposed Risk}) \le \text{Portfolio Capital} \times \text{max\_portfolio\_heat\_pct}$ (**8.0% max heat ceiling**).

### 10.2 Pillar 2: Execution Velocity & Flash-Fill Circuit Breaker
* **Sliding Fill Window Tracker (`execution_velocity_tracker`)**: `vps-callback` maintains a 60-second sliding execution window.
* **15-Minute `VELOCITY_LOCKOUT`**: If $\ge 2$ trades transition to `OPEN` within 60 seconds, the system immediately trips a 15-minute global lockout in `market_context` and sends a high-priority alert to Telegram.
* All downstream pending order execution routines (`executePendingOrders`) and signal ingestion desks automatically pause while the lockout is active.

### 10.3 Pillar 3: Real-Time Dynamic Spread & Liquidity Gate in EA
* In `RaineInvestEA.mq5`, before executing `OrderSend()`, the EA calculates live spread in points:
  $$\text{Live Spread} = \frac{\text{Ask} - \text{Bid}}{\text{Point}}$$
* Compares against asset-specific thresholds:
  - **Forex Majors/Minors:** Max 35 points.
  - **Precious Metals (`XAUUSD`, `XAGUSD`):** Max 45 points.
  - **Energy (`UKOIL`, `USOIL`):** Max 60 points.
  - **Equity Indices (`US30`, `NAS100`, `SPX500`, `GER30`, `JP225`):** Max 150 points.
  - **Crypto / Equities (`BTCUSD`, `ETHUSD`, Tech Stocks):** Max 200 points.
* If spread is blown out during news spikes or rollover liquidity gaps, the order is aborted with `SPREAD_TOO_WIDE` to protect entry R:R.

### 10.4 Pillar 4: Pre-Flight Margin Level ($\ge 300\%$) & Free Margin Protection
* In `RaineInvestEA.mq5`, before submitting any order to the broker:
  - Verifies `AccountInfoDouble(ACCOUNT_MARGIN_LEVEL) >= 300.0%`.
  - Checks candidate required margin via `OrderCalcMargin()` to ensure required margin $\le 50\%$ of `ACCOUNT_MARGIN_FREE`.
  - Rejects over-leveraged trades cleanly with `MARGIN_LEVEL_BELOW_300` / `INSUFFICIENT_FREE_MARGIN_BUFFER` callbacks before broker stop-outs can occur.

### 10.5 Pillar 5: Order Queue Serialization & Staggered Dispatch
* In `RaineInvestEA.mq5` (`ProcessTrades`), inserts a `Sleep(250)` delay between consecutive `ExecuteTrade()` calls and `Sleep(100)` between modifications/closes.
* Serializes broker execution to prevent MT5 Error 10018 (`TRADE_RETCODE_BUSY`) and ensures orderly transaction attribution on the Supabase ledger.

---

## 11. Statistical Risk Basis: VaR, CVaR & Monte Carlo

The presets in §5.2 and the breakers in §6 are fixed numbers. This section gives them a statistical
basis: given a strategy's actual trade history, how likely is each preset to trip its own breakers?
The functions live in `packages/risk/var.ts`; the go-live gate in `packages/backtest/gate.ts` uses
them (see [Backtesting](Backtesting.md)).

### 11.1 Definitions

All figures are positive loss fractions of equity.

* **Value at Risk (VaR) at confidence $c$**: the loss that is exceeded on only $(1-c)$ of periods.
  A 99% daily VaR of 3% means one day in a hundred loses more than 3%.
* **Conditional VaR (CVaR, Expected Shortfall)**: the *average* loss on those worst $(1-c)$ periods.
  CVaR ≥ VaR, and it is the better number for sizing because it describes how bad the bad days are.

$$\text{VaR}_c = -Q_{1-c}(r) \qquad \text{CVaR}_c = -\mathbb{E}\left[r \mid r \le Q_{1-c}(r)\right]$$

Three estimators are provided because each fails differently:

| Estimator | Function | Assumption | Use when |
| :--- | :--- | :--- | :--- |
| Historical | `historicalVaR`, `historicalCVaR` | none; uses the observed returns | default; ≥ 250 observations |
| Gaussian | `parametricVaR`, `parametricCVaR` | returns are normal | sanity check only; understates fat tails |
| Cornish-Fisher | `cornishFisherVaR` | normal adjusted for skew and kurtosis | short history that is clearly non-normal |

Trading returns are fat-tailed (gaps, news spikes, catastrophic stops), so when historical VaR is well
above Gaussian VaR, believe the historical number.

### 11.2 Which returns to measure

* **Per trade**: `rMultiplesToReturns(r, risk_per_trade_pct)`. A −1R trade at 2% risk is −2%, but a
  bar-close stop or a catastrophic stop can lose −1.2R to −3R, which is exactly what VaR picks up.
* **Per day**: `dailyReturns(...)` groups trades into UTC days. Compare 99% daily CVaR with
  `max_daily_drawdown_pct`.
* **Over a horizon**: Monte Carlo (below). The square-root-of-time rule (`scaleVaR`) assumes independent
  periods and understates risk when losses cluster.

### 11.3 Monte Carlo of the drawdown breakers

`monteCarloTrades(rMultiples, options)` resamples the strategy's own trades into thousands of possible
futures and compounds each at `risk_per_trade_pct` of current equity. For every path it records the
max drawdown, whether a day lost more than the daily limit, the longest losing streak and the final
return. It reports:

* `probDrawdownBreach`: P(the all-time breaker at `max_drawdown_pct` trips within the horizon)
* `probDailyBreach`: P(the daily breaker trips at least once)
* drawdown median / p95 / p99, horizon return percentiles, horizon VaR and CVaR, losing streaks

Options that matter:

* `horizonTrades`: trades until the next review (e.g. a quarter of live trading).
* `blockLength` > 1: block bootstrap. Keeps runs of consecutive trades together so losing streaks and
  regime clustering are preserved. The gate uses 5. Plain resampling (1) assumes trades are independent
  and makes long streaks look rarer than they are.
* `seed`: results are reproducible.

### 11.4 Calibrating presets from evidence

* `assessPammTiers(r, { horizonTrades })` runs the Monte Carlo for each §5.2 preset with that preset's
  own risk per trade and breakers.
* `maxSafeRiskPerTrade(r, { drawdownLimit, maxBreachProbability, horizonTrades })` returns the largest
  risk per trade (from a grid) whose breach probability stays under a target, e.g. "at most a 5% chance
  of a 10% drawdown in the next 200 trades". This is how `risk_per_trade_pct` should be set, instead of
  a fixed 1% / 1.5% / 2%.

Policy for using the numbers:

1. Only out-of-sample or live trades feed the model, with at least 100 trades; fewer gives a false sense
   of precision.
2. A preset whose `probDrawdownBreach` is above 5% over the review horizon is mis-calibrated: lower its
   risk per trade to the `maxSafeRiskPerTrade` value or widen the breaker with investors' consent.
3. Recompute after every review period and after any strategy change. A strategy change resets the
   evidence: the new rule must pass the go-live gate first.
4. Sizing modifiers in §4.2 (confluence 1.25×, FOMC 1.5×) raise effective risk above
   `risk_per_trade_pct`. Run the Monte Carlo at the highest effective risk a trade can reach, not the base.

### 11.5 Limits of the model

The model learns only from the history it is given. It cannot foresee a regime the strategy has never
traded, a broker failure, or liquidity gaps larger than any in the sample. It complements the hard
breakers in §6 and §8; it does not replace them.

## Owner orders (`agent-trade` action `OWNER_ORDER`)

The owner can place their own pending orders on the master broker account through `agent-trade`,
without the agents' signal pipeline. Limits in code (`packages/risk/owner-order.ts`):

- pending orders only: `SELL`/`BUY` with `LIMIT` or `STOP`; both a stop loss and a take profit;
- 0.01 to 0.1 lots; take profit at least as far from entry as the stop;
- loss at the stop at most `OWNER_MAX_RISK_PCT` of live broker equity (3% by default, never above 5%);
- the agents' open legs plus this order within the 6% open-risk cap;
- an expiry no more than 24 hours ahead; the auto-trading kill switch still applies.

Callers: the cron secret or the service role key, or the owner's own session (admin JWT with a
matching `user_id`). The `user_id` must be the master account's. Body:

```json
{ "action": "OWNER_ORDER", "user_id": "<master user id>",
  "order": { "symbol": "XAUUSD", "side": "SELL", "order_type": "STOP", "volume": 0.01,
             "entry": 3580, "stop_loss": 3592, "take_profit": 3556, "expires_at": "2026-12-23T20:00:00Z" } }
```

Owner orders are not written to `user_trades`. They are the owner's trades: the position manager
leaves them alone and the drawdown ledger counts their result as manual. Each attempt is audited as
`OWNER_ORDER_PLACED`, `OWNER_ORDER_REJECTED` or `OWNER_ORDER_FAILED`; the client id starts with `RO_`.

**Cancelling (`OWNER_CANCEL`, 26 Dec 2026).** `{ "action": "OWNER_CANCEL", "user_id": ..., "order_id": "<ticket>" }`
cancels one pending order, and only one that an `OWNER_ORDER_PLACED` audit row recorded, so an
agent's order or one placed by hand at the broker is never touched (`ownerCancelTarget`). It runs
even while auto-trading is paused, because it only removes exposure. Audited as
`OWNER_ORDER_CANCELLED` (with the broker's expiration type and time), `OWNER_CANCEL_REJECTED` or
`OWNER_CANCEL_FAILED`. Added after GBPJPY sell limit 648294831, sent with a 25 Dec 10:00 UTC expiry,
was still pending at the broker on 26 Dec.

## Signal and trade separation (27 Dec 2026)

A **signal** is judged on its quality only: trend, structure, R:R, news, the edge gate and tier. A **trade** is one account's decision to act on it.

- **agent-day and agent-swing no longer check the owner's account size.** The pre-AI stop bound, the Origination Risk Governors (agent-day's fixed $45 on $1,500, agent-swing's 2% of capital) and agent-swing's S-tier LTF drilldown routing were removed. No setup is rejected, moved or re-routed because one account is too small.
- **Each signal records the account it needs** in `entry_plan_json.capital_fit` (`risk_usd_min_lot`, `min_account_usd`, `owner_cap_usd`, `owner_fits`, `risk_pct`), and its summary ends with a line such as "Needs an account of about $1,249 at 2% risk (0.01 lot risks $24.97)."
- **agent-trade decides per account.** When every account is blocked (risk budget at the minimum lot, open-risk cap, drawdown breakers), the signal **stays APPROVED and published**; `trade_opportunities.execution_skip_reason` records why, and the audit row `EXECUTION_SKIPPED_NO_VOLUME` carries `signal_kept: true`. Signal-level guards in agent-trade (wrong-side stop, R:R after stop adjustment, stale price, fakeout volume) still reject the signal.
- **An account's entry never overwrites the signal's.** When smart order sizing moves a limit entry so the minimum lot fits, it is stored as `entry_plan_json.executed_price`; `price` stays as published, and the position manager reads `executed_price` first.
