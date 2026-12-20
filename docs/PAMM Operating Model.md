# PAMM Operating Model

How RaineInvest is structured as a business: what each layer does, where client money sits, and which
licence each layer needs. Read with [PAMM Risk Management](PAMM%20Risk%20Management.md) (how trades are
sized) and [Backtesting](Backtesting.md) (how rules earn the right to trade).

> **Not legal advice.** Licensing below reflects the Securities Industry Act, 2016 (Act 929) and the SEC
> Ghana Licensing Guidelines 2020 as publicly documented. Whether forex/CFD/crypto trading through an
> offshore broker falls under the SEC, the Bank of Ghana or neither must be confirmed by a Ghanaian
> securities lawyer or the SEC (0800 100 065, helpdesk@sec.gov.gh) before taking outside money.

## 1. Three layers, kept separate

| Layer | What it is | Client money held by | Discretion over client money | Indicative licence path |
| :--- | :--- | :--- | :--- | :--- |
| **1. Signal engine** | The agents, strategies, risk model and backtest harness. RaineSoft's IP. | Nobody | None | None (software) |
| **2. Advisory** | Clients receive signals and place trades themselves in their own broker accounts. | The client's own broker account | None: the client decides | Investment adviser (individual GH¢200k / corporate GH¢1m minimum paid-up capital) |
| **3. Managed accounts (PAMM)** | RaineInvest trades a master account; followers' accounts copy it at the broker. | **The broker only** | Yes | Fund manager (GH¢2m minimum paid-up capital), or the SEC regulatory sandbox first |

Capital figures are from Schedule 4 of the SEC Licensing Guidelines 2020 and can be changed by Gazette
notice; confirm current figures and the liquid-capital requirement (Financial Resources Guidelines 2025)
with the SEC.

**Start at layer 2 and move to layer 3 only once licensed.** The products map to layers as follows:

| Product (README) | Layer today | What has to change |
| :--- | :--- | :--- |
| Performance Plan (30% profit split) | 3 | Fees collected through the broker's PAMM performance-fee mechanism with the existing high-water mark, never from a RaineInvest-held wallet |
| Managed / autopilot (20% performance fee, automated execution) | 3 (it trades the client's account) | Either licence it as layer 3, or offer a signals-only tier (layer 2) where the client confirms each trade |
| Developer API (shelved) | 2 | Signals only; no execution on behalf of clients |

## 2. The money rule

**Client money only ever sits at the broker, in an account in the client's name or the broker's
segregated PAMM structure. RaineInvest never receives, holds, pools or moves client funds.**

```
Client ──deposit──▶ Broker (client's PAMM investor account)
                       ▲            │
     RaineInvest trades │            │ broker deducts performance fee at the high-water mark
       master account   │            ▼
                    RaineInvest ◀── fee only (its own revenue)
```

Why it matters: in November 2019 the SEC revoked 53 fund managers' licences; among the reasons were
failure to segregate client funds from operating funds and using client funds for operating costs.

### Gaps in the current code against this rule

* `agent-treasury` `CLEAR_DEPOSIT` credits a RaineInvest-held `wallets` balance from `deposit_requests`
  cleared by an admin. That means clients pay RaineInvest, which then holds a liability to them
  (the `solvency_ratio` of "user wallet liabilities"). Under the rule above, deposits go straight to the
  broker and RaineInvest keeps no client balances.
* The "Execute Internal PAMM Broker Transfer" step only writes an audit log with a random
  `EXN-TRF-` id; no broker API is called. The ledger therefore records broker transfers that did not
  happen. Until this is replaced by a real broker transfer (or removed with the wallet model), treat
  every `EXNESS_INTERNAL_TRANSFER_EXECUTED` entry as unverified.
* Deposit status and wallet balance are updated in two separate statements; a failure between them
  leaves a cleared deposit without a credit. Moot once wallets are removed, but a reason not to extend
  this path.

## 3. Licensing path, minimum first

1. **Now:** run layer 1 internally and paper-trade. Every rule passes the [go-live gate](Backtesting.md).
2. **Layer 2:** apply for an investment adviser licence (SEC Form 1 for the company, Form 3 for each
   representative, business plan, organisation chart, fit-and-proper declarations, tax clearance,
   SEC-registered auditor, notarised declaration that business has not commenced, evidence of minimum
   capital). Sell signals; clients execute.
3. **Sandbox:** apply under the SEC Regulatory Sandbox Licensing guidelines to test automated execution
   on a capped number of client accounts.
4. **Layer 3:** fund manager licence (minimum GH¢2m paid-up capital; fund products also need at least
   three directors, one third independent). Only then enable PAMM followers and the Performance Plan.

## 4. Marketing

The README describes the system "automatically marketing its performance". Advertising returns to the
public is regulated (SEC Conduct of Business rules on advertisements). Until licensed:

* publish only replayed or backtested results produced by the harness, labelled as such, with costs and
  drawdowns shown next to returns;
* never present backtests as live results, and never promise returns.

## 5. Governance

* Risk presets are recalibrated from evidence each review period (§11 of the risk document).
* A strategy change resets the evidence: the new rule passes the gate before it trades.
* Client-facing numbers come from `replaySignals` on recorded signals, not from `resolve-outcomes`,
  whose grading is optimistic (see Backtesting, "Fill and exit model").
