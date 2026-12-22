/**
 * Validation of the master account's risk settings (invest.user_risk_settings, is_master_account).
 * agent-day and agent-swing size every stop check from these. An unreadable or invalid row must
 * stop the run rather than fall back to a made-up account, so this returns a reason instead of
 * defaults. Pure, so it is testable under node --test.
 */

/** risk_per_trade_pct above this is treated as a typo (it is a fraction: 0.01 = 1%). */
export const MAX_RISK_PER_TRADE_PCT = 0.05;

export type MasterRiskSettings =
  | { ok: true; portfolioCapital: number; riskPerTradePct: number; highWaterMark: number }
  | { ok: false; reason: string };

export function parseMasterRiskSettings(row: unknown, readError?: { message?: string } | null): MasterRiskSettings {
  if (readError) return { ok: false, reason: `could not read master risk settings: ${readError.message ?? "unknown error"}` };
  if (!row || typeof row !== "object") return { ok: false, reason: "no master account in user_risk_settings (is_master_account = true)" };
  const r = row as Record<string, unknown>;
  const capital = Number(r.portfolio_capital);
  if (!Number.isFinite(capital) || capital <= 0) {
    return { ok: false, reason: `master portfolio_capital is not a positive number (${String(r.portfolio_capital)})` };
  }
  const risk = Number(r.risk_per_trade_pct);
  if (!Number.isFinite(risk) || risk <= 0 || risk > MAX_RISK_PER_TRADE_PCT) {
    return { ok: false, reason: `master risk_per_trade_pct must be above 0 and at most ${MAX_RISK_PER_TRADE_PCT} (got ${String(r.risk_per_trade_pct)})` };
  }
  const hwm = Number(r.high_water_mark_equity);
  return { ok: true, portfolioCapital: capital, riskPerTradePct: risk, highWaterMark: Number.isFinite(hwm) && hwm > 0 ? hwm : capital };
}
