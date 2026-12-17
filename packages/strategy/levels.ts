/**
 * Sanity checks for model-proposed trade levels before anything is saved.
 * Returns an error message, or null when the levels are usable.
 *
 * Only LONG/SHORT are checked; other directions (NONE, REQUIRE_LTF_DRILLDOWN)
 * carry no executable levels. take_profit_1 is optional.
 */
export function validateLevels(
  direction: string | null | undefined,
  entry: number,
  stop: number,
  tp1: number | null | undefined,
  tp2: number,
): string | null {
  if (direction !== "LONG" && direction !== "SHORT") return null;
  for (const [name, v] of [["entry", entry], ["stop_loss", stop], ["take_profit_2", tp2]] as const) {
    if (!Number.isFinite(v) || v <= 0) return `${name} is not a positive number (${v})`;
  }
  const hasTp1 = tp1 !== null && tp1 !== undefined && !Number.isNaN(Number(tp1)) && Number(tp1) !== 0;
  if (hasTp1 && (!Number.isFinite(Number(tp1)) || Number(tp1) <= 0)) return `take_profit_1 is not a positive number (${tp1})`;

  if (direction === "LONG") {
    if (stop >= entry) return `LONG stop_loss ${stop} must be below entry ${entry}`;
    if (tp2 <= entry) return `LONG take_profit_2 ${tp2} must be above entry ${entry}`;
    if (hasTp1 && Number(tp1) <= entry) return `LONG take_profit_1 ${tp1} must be above entry ${entry}`;
  } else {
    if (stop <= entry) return `SHORT stop_loss ${stop} must be above entry ${entry}`;
    if (tp2 >= entry) return `SHORT take_profit_2 ${tp2} must be below entry ${entry}`;
    if (hasTp1 && Number(tp1) >= entry) return `SHORT take_profit_1 ${tp1} must be below entry ${entry}`;
  }
  // A stop more than 25% away from entry is almost certainly a unit/decimal error.
  if (Math.abs(entry - stop) / entry > 0.25) return `stop distance ${Math.abs(entry - stop)} is more than 25% of entry ${entry}`;
  return null;
}
