/**
 * Scores a managed-analyst proposal against the 30m bars that followed it.
 *
 * Conservative by design, so the track record does not flatter the analyst:
 * - Only bars that open at or after the proposal count; the rest of the bar it was
 *   made in is unknown.
 * - The order fills when a bar trades through the entry (a short fills on a high at
 *   or above it). On the fill bar only the stop counts: if the bar also reached a
 *   target, we cannot tell which came first.
 * - A bar that reaches both the stop and a target is a loss.
 * - The trade is won when take_profit_1 is reached, scored at take_profit_1's R.
 * - Unfilled at the deadline: NOT_FILLED. Target reached before the fill: CANCELLED
 *   (the move happened without us). Still open after the maximum hold: EXPIRED,
 *   scored at the last close.
 */
import type { AnalystProfile } from "./analyst-gates.ts";

export type AnalystOutcome = "WON" | "LOST" | "EXPIRED" | "NOT_FILLED" | "CANCELLED";

/** How long an unfilled limit order lives. */
export const ORDER_TTL_MS: Record<AnalystProfile, number> = { intraday: 2 * 3_600_000, swing: 48 * 3_600_000 };
/** How long a filled trade is held before it is scored at the last close. */
export const MAX_HOLD_MS: Record<AnalystProfile, number> = { intraday: 24 * 3_600_000, swing: 10 * 86_400_000 };

export interface ResolvableProposal {
  profile: AnalystProfile;
  direction: "LONG" | "SHORT";
  entry_price: number;
  stop_loss: number;
  take_profit_1: number | null;
  take_profit_2: number | null;
  created_at: string;
  /** Deadline for the order to fill; defaults to created_at + ORDER_TTL_MS. */
  expires_at?: string | null;
}

export interface OutcomeBar {
  ts: string;
  h: number;
  l: number;
  c: number;
}

export interface Resolution {
  outcome: AnalystOutcome | null;
  outcome_at: string | null;
  filled_at: string | null;
  r_multiple: number | null;
}

const BAR_MS = 30 * 60_000;
const r2 = (x: number) => Math.round(x * 100) / 100;

export function resolveProposal(p: ResolvableProposal, bars: OutcomeBar[], now: Date = new Date()): Resolution {
  const short = p.direction === "SHORT";
  const entry = Number(p.entry_price);
  const stop = Number(p.stop_loss);
  const target = Number(p.take_profit_1 ?? p.take_profit_2);
  const risk = Math.abs(entry - stop);
  const open = { outcome: null, outcome_at: null, filled_at: null, r_multiple: null };
  if (!(risk > 0) || !Number.isFinite(target)) return open;

  const created = Date.parse(p.created_at);
  const deadline = p.expires_at ? Date.parse(p.expires_at) : created + ORDER_TTL_MS[p.profile];
  const ordered = bars
    .filter((b) => Date.parse(b.ts) >= created)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));

  const hitsStop = (b: OutcomeBar) => (short ? b.h >= stop : b.l <= stop);
  const hitsTarget = (b: OutcomeBar) => (short ? b.l <= target : b.h >= target);
  const fills = (b: OutcomeBar) => (short ? b.h >= entry : b.l <= entry);
  const rAt = (price: number) => r2((short ? entry - price : price - entry) / risk);

  let filledAt: number | null = null;
  let last: OutcomeBar | null = null;
  for (const b of ordered) {
    const t = Date.parse(b.ts);
    last = b;
    if (filledAt === null) {
      if (t >= deadline) {
        return { outcome: "NOT_FILLED", outcome_at: new Date(deadline).toISOString(), filled_at: null, r_multiple: null };
      }
      if (fills(b)) {
        filledAt = t;
        if (hitsStop(b)) return { outcome: "LOST", outcome_at: b.ts, filled_at: b.ts, r_multiple: -1 };
        continue;
      }
      if (hitsTarget(b)) return { outcome: "CANCELLED", outcome_at: b.ts, filled_at: null, r_multiple: null };
      continue;
    }
    if (t - filledAt >= MAX_HOLD_MS[p.profile]) {
      return { outcome: "EXPIRED", outcome_at: b.ts, filled_at: new Date(filledAt).toISOString(), r_multiple: rAt(Number(b.c)) };
    }
    if (hitsStop(b)) return { outcome: "LOST", outcome_at: b.ts, filled_at: new Date(filledAt).toISOString(), r_multiple: -1 };
    if (hitsTarget(b)) return { outcome: "WON", outcome_at: b.ts, filled_at: new Date(filledAt).toISOString(), r_multiple: rAt(target) };
  }

  // No decision from the bars so far. An order whose deadline passed with no bar
  // after it (data gap, market closed) is still unfilled once a bar's worth has gone by.
  if (filledAt === null && now.getTime() >= deadline + BAR_MS && (!last || Date.parse(last.ts) < deadline)) {
    return { outcome: "NOT_FILLED", outcome_at: new Date(deadline).toISOString(), filled_at: null, r_multiple: null };
  }
  return { ...open, filled_at: filledAt === null ? null : new Date(filledAt).toISOString() };
}
