/**
 * Fill only the take-profit levels a plan is missing.
 *
 * Targets come from market structure. A target is replaced only when it is missing or unusable:
 * not a positive number, on the wrong side of the entry, or not beyond the previous target in the
 * trade direction. A valid structural target is never pulled further out to improve R:R; a plan
 * whose structural targets give too little reward must fail the R:R filter instead.
 *
 * Filled levels use simple spacing from the risk distance:
 *   TP1 = entry + max(risk x tp1RiskMultiple, minTp1Distance)
 *   TP2 = TP1 + 1.0 x risk
 *   TP3 = TP2 + 1.5 x risk
 */
export type TargetSide = "LONG" | "SHORT";

export interface TargetFillInput {
  side: TargetSide;
  entry: number;
  stop: number;
  tp1?: number | null;
  tp2?: number | null;
  tp3?: number | null;
  /** Risk multiple for a missing TP1 (default 0.8). */
  tp1RiskMultiple?: number;
  /** Minimum distance for a missing TP1, e.g. 0.8 x ATR (default 0). */
  minTp1Distance?: number;
}

export interface TargetFillResult {
  tp1: number | null;
  tp2: number | null;
  tp3: number | null;
  /** Which levels were filled, e.g. ["tp3"]. Empty when every structural target was kept. */
  filled: Array<"tp1" | "tp2" | "tp3">;
}

const round5 = (x: number) => Number(x.toFixed(5));
const usable = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

export function fillMissingTargets(input: TargetFillInput): TargetFillResult {
  const { side, entry, stop } = input;
  const risk = Math.abs(entry - stop);
  const tp1In = input.tp1 ?? null;
  const tp2In = input.tp2 ?? null;
  const tp3In = input.tp3 ?? null;
  if (!(risk > 0) || !usable(entry)) return { tp1: tp1In, tp2: tp2In, tp3: tp3In, filled: [] };

  const dir = side === "LONG" ? 1 : -1;
  const beyond = (level: number | null, ref: number): level is number => usable(level) && (level - ref) * dir > 0;
  const filled: TargetFillResult["filled"] = [];

  let tp1 = tp1In;
  if (!beyond(tp1, entry)) {
    const dist = Math.max(risk * (input.tp1RiskMultiple ?? 0.8), input.minTp1Distance ?? 0);
    tp1 = round5(entry + dir * dist);
    filled.push("tp1");
  }
  let tp2 = tp2In;
  if (!beyond(tp2, tp1 as number)) {
    tp2 = round5((tp1 as number) + dir * risk);
    filled.push("tp2");
  }
  let tp3 = tp3In;
  if (!beyond(tp3, tp2 as number)) {
    tp3 = round5((tp2 as number) + dir * risk * 1.5);
    filled.push("tp3");
  }
  return { tp1, tp2, tp3, filled };
}
