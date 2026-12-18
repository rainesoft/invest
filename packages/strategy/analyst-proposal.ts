/**
 * Server-side checks on an assessment submitted by the managed analyst.
 *
 * The model proposes; this code decides what is stored. Nothing here trades:
 * accepted proposals go to invest.analyst_proposals for review and comparison.
 */
import { validateLevels } from "./levels.ts";

export const MAX_CONFIDENCE = 95;
/** Reward to risk to the final target. Below this a setup is not worth taking. */
export const MIN_RR = 1.2;
/** How far the entry may sit from the current price, in ATRs. */
export const MAX_ENTRY_ATR = 3;
/** Below this the analyst is guessing: on 18 Dec, 40-52% BTCUSD shorts lost 9 of 9. */
export const MIN_TRADE_CONFIDENCE = 55;

export interface AssessmentInput {
  decision: "TRADE" | "NO_TRADE";
  direction?: "LONG" | "SHORT" | null;
  entry_price?: number | null;
  stop_loss?: number | null;
  take_profit_1?: number | null;
  take_profit_2?: number | null;
  confidence: number;
}

export interface MarketRef {
  current_price: number;
  atr_14: number | null;
}

export interface CheckedAssessment {
  ok: boolean;
  /** Why the proposal was refused; null when ok. */
  error: string | null;
  confidence: number;
  rr: number | null;
}

export function clampConfidence(c: unknown): number {
  const n = Number(c);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.min(MAX_CONFIDENCE, Math.max(0, n)) * 10) / 10;
}

export function checkAssessment(a: AssessmentInput, market: MarketRef): CheckedAssessment {
  const confidence = clampConfidence(a.confidence);
  if (a.decision === "NO_TRADE") return { ok: true, error: null, confidence, rr: null };

  const fail = (error: string, rr: number | null = null): CheckedAssessment => ({ ok: false, error, confidence, rr });
  if (confidence < MIN_TRADE_CONFIDENCE) {
    return fail(`confidence ${confidence} is below ${MIN_TRADE_CONFIDENCE}; submit NO_TRADE when the evidence is this mixed`);
  }
  if (a.direction !== "LONG" && a.direction !== "SHORT") return fail("a TRADE needs direction LONG or SHORT");
  const entry = Number(a.entry_price);
  const stop = Number(a.stop_loss);
  const tp2 = Number(a.take_profit_2);
  const tp1 = a.take_profit_1 == null ? null : Number(a.take_profit_1);

  const levelError = validateLevels(a.direction, entry, stop, tp1, tp2);
  if (levelError) return fail(levelError);

  const rr = Math.round((Math.abs(tp2 - entry) / Math.abs(entry - stop)) * 100) / 100;
  if (rr < MIN_RR) return fail(`reward to risk ${rr} is below ${MIN_RR}`, rr);

  const price = Number(market.current_price);
  const atr = Number(market.atr_14);
  if (Number.isFinite(price) && price > 0 && Number.isFinite(atr) && atr > 0) {
    const away = Math.abs(entry - price) / atr;
    if (away > MAX_ENTRY_ATR) {
      return fail(`entry ${entry} is ${away.toFixed(1)} ATR from the current price ${price} (limit ${MAX_ENTRY_ATR})`, rr);
    }
  }
  return { ok: true, error: null, confidence, rr };
}

/** Start of the bar that contains `now`, so one proposal per symbol per bar. */
export function barStart(now: Date, timeframeMs: number): Date {
  return new Date(Math.floor(now.getTime() / timeframeMs) * timeframeMs);
}
