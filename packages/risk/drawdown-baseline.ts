/**
 * Keep the owner's manual trades (and deposits and withdrawals) out of the agents' drawdown limits.
 *
 * The master broker account carries both the agents' trades and trades the owner places by hand.
 * `portfolio_capital` follows the broker balance (real money, used for sizing), but the drawdown
 * baselines (`high_water_mark_equity`, `daily_starting_equity`) must move only with the agents'
 * results. So every balance change is split into:
 * - agent P&L: deals on positions the platform opened (their IDs are `user_trades.meta_api_order_id`);
 * - everything else: deals on positions nobody here opened (manual trades) and balance operations
 *   (deposits, withdrawals, credits, corrections). The baselines move by that amount, so it shows
 *   up as neither drawdown nor a new high.
 * Floating P&L works the same way: sizing equity leaves out open positions the platform did not open.
 *
 * Pure functions, tested with `node --test packages/risk/*.test.ts`.
 */

/** A MetaApi history deal (only the fields used here). */
export interface BrokerDeal {
  id?: unknown;
  type?: unknown;
  positionId?: unknown;
  profit?: unknown;
  swap?: unknown;
  commission?: unknown;
  time?: unknown;
}

/** Where the last ledger pass stopped: the newest deal time seen, and the deal IDs at exactly that time. */
export interface LedgerCursor {
  time: string;
  ids: string[];
}

export interface NonAgentChange {
  /** Net result of deals on positions the platform did not open. */
  manual: number;
  /** Deposits, withdrawals and other balance operations. */
  balanceOps: number;
  /** manual + balanceOps: how far the baselines move. */
  shift: number;
  /** Net result of deals on the platform's own positions (for the audit trail). */
  agent: number;
  manualDeals: number;
  balanceDeals: number;
  agentDeals: number;
  cursor: LedgerCursor;
}

const TRADE_DEAL_TYPES = new Set(["DEAL_TYPE_BUY", "DEAL_TYPE_SELL"]);

function num(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : 0;
  return Number.isFinite(n) ? n : 0;
}

/** Cash effect of one deal on the balance: profit + swap + commission. */
export function dealAmount(d: BrokerDeal): number {
  return num(d.profit) + num(d.swap) + num(d.commission);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Split the deals after `cursor` into agent, manual and balance-operation amounts, and return the
 * cursor to store next. A deal is counted once: deals before the cursor time, and deals at exactly
 * that time whose ID is in `cursor.ids`, were counted by an earlier pass.
 */
export function nonAgentChange(deals: readonly BrokerDeal[], agentPositionIds: ReadonlySet<string>, cursor: LedgerCursor): NonAgentChange {
  const cursorMs = Date.parse(cursor.time);
  const seen = new Set(cursor.ids);
  let manual = 0, balanceOps = 0, agent = 0, manualDeals = 0, balanceDeals = 0, agentDeals = 0;
  let newestMs = Number.isFinite(cursorMs) ? cursorMs : -Infinity;
  let newestIds = new Set(cursor.ids);

  for (const d of deals) {
    const t = Date.parse(String(d.time ?? ""));
    if (!Number.isFinite(t)) continue;
    const id = String(d.id ?? "");
    if (Number.isFinite(cursorMs) && (t < cursorMs || (t === cursorMs && seen.has(id)))) continue;

    const amount = dealAmount(d);
    const pos = d.positionId === undefined || d.positionId === null ? "" : String(d.positionId);
    if (TRADE_DEAL_TYPES.has(String(d.type)) && pos !== "") {
      if (agentPositionIds.has(pos)) { agent += amount; agentDeals++; } else { manual += amount; manualDeals++; }
    } else {
      balanceOps += amount;
      balanceDeals++;
    }

    if (t > newestMs) { newestMs = t; newestIds = new Set([id]); } else if (t === newestMs) newestIds.add(id);
  }

  const next: LedgerCursor = Number.isFinite(newestMs)
    ? { time: new Date(newestMs).toISOString(), ids: [...newestIds] }
    : { ...cursor };
  return {
    manual: round2(manual), balanceOps: round2(balanceOps), shift: round2(manual + balanceOps), agent: round2(agent),
    manualDeals, balanceDeals, agentDeals, cursor: next,
  };
}

/**
 * Move the drawdown baselines by `shift` (the non-agent part of the balance change), then let the
 * high-water mark rise to the new capital if the agents made a new high. A baseline that would end
 * at or below zero falls back to the capital, so the limits keep working.
 */
export function shiftBaselines(
  current: { dailyStart: number; hwm: number },
  shift: number,
  newCapital: number,
): { dailyStart: number; hwm: number } {
  const dailyStart = current.dailyStart + shift;
  const hwm = current.hwm + shift;
  return {
    dailyStart: round2(dailyStart > 0 ? dailyStart : newCapital),
    hwm: round2(Math.max(hwm > 0 ? hwm : newCapital, newCapital)),
  };
}

/**
 * Floating P&L (profit + swap) of open positions the platform did not open. Null when any of
 * them has no readable profit: the caller then cannot remove it and must use raw equity.
 */
export function manualFloatingPnl(positions: readonly any[], agentPositionIds: ReadonlySet<string>): number | null {
  let sum = 0;
  for (const p of positions) {
    const id = String(p?.id ?? "");
    if (id !== "" && agentPositionIds.has(id)) continue;
    const raw = p?.profit;
    if (raw === null || raw === undefined || raw === "" || !Number.isFinite(Number(raw))) return null;
    sum += Number(raw) + num(p?.swap);
  }
  return round2(sum);
}

/**
 * Broker equity without the floating P&L of manual positions, for sizing and the drawdown checks.
 * Falls back to raw equity when the manual part is unknown or would leave no positive equity.
 */
export function agentEquity(equity: number, manualFloating: number | null): number {
  if (manualFloating === null) return equity;
  const e = round2(equity - manualFloating);
  return e > 0 ? e : equity;
}
