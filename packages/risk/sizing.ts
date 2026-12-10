import { normalizeSide } from "../core/side.ts";

export type LotRoundingMode = "floor" | "round" | "ceil";

/** Tolerance (in step units) that absorbs binary floating point noise, e.g. 0.58 / 0.01 = 57.99999999999999. */
const STEP_EPSILON = 1e-9;

/** Number of decimals needed to represent a volume step exactly (0.01 -> 2, 0.1 -> 1, 1 -> 0, 1e-7 -> 7). */
export function stepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) {
    throw new Error(`Invalid volume step: ${step}`);
  }
  const text = step.toString().toLowerCase();
  if (text.includes("e-")) {
    const [mantissa, exponent] = text.split("e-");
    const mantissaDecimals = mantissa.includes(".") ? mantissa.split(".")[1].length : 0;
    return mantissaDecimals + Number(exponent);
  }
  return text.includes(".") ? text.split(".")[1].length : 0;
}

/**
 * Rounds a lot size to a whole number of broker volume steps using integer step math,
 * so the result is an exact decimal (0.58 stays 0.58, never 0.5700000000000001).
 * Returns 0 for non-finite or non-positive input volumes.
 */
export function roundLots(volume: number, step: number, mode: LotRoundingMode = "floor"): number {
  const decimals = stepDecimals(step);
  if (!Number.isFinite(volume) || volume <= 0) return 0;

  const units = volume / step;
  let wholeSteps: number;
  if (mode === "floor") {
    wholeSteps = Math.floor(units + STEP_EPSILON);
  } else if (mode === "ceil") {
    wholeSteps = Math.ceil(units - STEP_EPSILON);
  } else {
    wholeSteps = Math.round(units);
  }
  if (wholeSteps <= 0) return 0;
  return Number((wholeSteps * step).toFixed(decimals));
}

export type StopLossValidation =
  | { valid: true; riskDistance: number }
  | { valid: false; reason: string };

/**
 * Validates that an order has a usable protective stop:
 * entry and stop must be finite and > 0, and the stop must sit on the loss side of entry
 * (below entry for LONG, above entry for SHORT). Never place an order when this fails.
 */
export function validateStopLoss(side: unknown, entry: unknown, stop: unknown): StopLossValidation {
  let direction: "LONG" | "SHORT";
  try {
    direction = normalizeSide(side);
  } catch {
    return { valid: false, reason: `Invalid side ${JSON.stringify(side)}` };
  }

  const entryNum = typeof entry === "string" && entry.trim() !== "" ? Number(entry) : entry;
  const stopNum = typeof stop === "string" && stop.trim() !== "" ? Number(stop) : stop;

  if (typeof entryNum !== "number" || !Number.isFinite(entryNum) || entryNum <= 0) {
    return { valid: false, reason: `Missing or invalid entry price (${String(entry)})` };
  }
  if (typeof stopNum !== "number" || !Number.isFinite(stopNum) || stopNum <= 0) {
    return { valid: false, reason: `Missing or invalid stop loss (${String(stop)})` };
  }

  if (direction === "LONG" && !(stopNum < entryNum)) {
    return { valid: false, reason: `Stop loss ${stopNum} must be below entry ${entryNum} for a LONG` };
  }
  if (direction === "SHORT" && !(stopNum > entryNum)) {
    return { valid: false, reason: `Stop loss ${stopNum} must be above entry ${entryNum} for a SHORT` };
  }

  return { valid: true, riskDistance: Math.abs(entryNum - stopNum) };
}

/** True only when `risk` is a finite number within `cap`. NaN/Infinity never pass. */
export function isRiskWithinCap(risk: number, cap: number): boolean {
  return Number.isFinite(risk) && Number.isFinite(cap) && risk <= cap;
}

/**
 * Splits an allocation into Leg A (profit banking, ~70%) and Leg B (runner, ~30%) in whole
 * volume steps. Leg A is always >= Leg B; if the runner would be below one step the whole
 * volume goes to Leg A.
 */
export function splitLegs(
  volume: number,
  step: number,
  allowRunner = true,
  legAShare = 0.7,
): { legA: number; legB: number } {
  const decimals = stepDecimals(step);
  const totalSteps = Math.round(roundLots(volume, step, "round") / step);
  if (totalSteps <= 0) return { legA: 0, legB: 0 };
  const toLots = (steps: number) => Number((steps * step).toFixed(decimals));

  if (!allowRunner || totalSteps < 2) return { legA: toLots(totalSteps), legB: 0 };

  let aSteps = Math.round(totalSteps * legAShare);
  if (aSteps < 1) aSteps = totalSteps;
  let bSteps = totalSteps - aSteps;
  if (bSteps < 1) return { legA: toLots(totalSteps), legB: 0 };
  if (aSteps < bSteps) [aSteps, bSteps] = [bSteps, aSteps];
  return { legA: toLots(aSteps), legB: toLots(bSteps) };
}
