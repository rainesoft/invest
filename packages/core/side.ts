export type TradeSide = "LONG" | "SHORT";

/**
 * Normalizes a trade direction coming from the DB, an LLM or a broker into LONG/SHORT.
 * Accepts LONG/SHORT/BUY/SELL (case-insensitive, surrounding whitespace ignored).
 * Throws on anything else so an unknown direction can never silently become a SELL.
 */
export function normalizeSide(side: unknown): TradeSide {
  const normalized = tryNormalizeSide(side);
  if (!normalized) {
    throw new Error(`Invalid trade side: ${JSON.stringify(side)}`);
  }
  return normalized;
}

/** Same as normalizeSide but returns null instead of throwing. */
export function tryNormalizeSide(side: unknown): TradeSide | null {
  if (typeof side !== "string") return null;
  const upper = side.trim().toUpperCase();
  if (upper === "LONG" || upper === "BUY") return "LONG";
  if (upper === "SHORT" || upper === "SELL") return "SHORT";
  return null;
}

/** True for LONG/BUY, false for SHORT/SELL. Throws on unknown input. */
export function isLongSide(side: unknown): boolean {
  return normalizeSide(side) === "LONG";
}

export type AiDirection = TradeSide | "REQUIRE_LTF_DRILLDOWN";

/**
 * Resolves the direction from an LLM tool call. `direction` (free-form) takes precedence over
 * `recommended_direction`, but only LONG/SHORT/BUY/SELL/REQUIRE_LTF_DRILLDOWN are accepted, and two
 * contradictory sides are rejected. Returns null when the output is not a usable direction.
 */
export function resolveAiDirection(direction: unknown, recommended: unknown): AiDirection | null {
  const parse = (v: unknown): AiDirection | null | undefined => {
    if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) return undefined;
    if (typeof v === "string" && v.trim().toUpperCase() === "REQUIRE_LTF_DRILLDOWN") return "REQUIRE_LTF_DRILLDOWN";
    return tryNormalizeSide(v);
  };
  const d = parse(direction);
  const r = parse(recommended);
  if (d === null || r === null) return null;
  if (d && r && d !== "REQUIRE_LTF_DRILLDOWN" && r !== "REQUIRE_LTF_DRILLDOWN" && d !== r) return null;
  return d ?? r ?? null;
}
