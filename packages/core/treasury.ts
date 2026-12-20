/**
 * invest.system_settings "treasury_status": the solvency flag agent-trade checks before trading.
 *
 * agent-treasury stores it as a JSON object; vps-poll and exness-history-sync used to store a JSON
 * string and always wrote is_solvent: true. Readers that expected an object then saw no flag and
 * treated the treasury as solvent (fail open). Everything now goes through these helpers.
 */
export interface TreasuryStatus {
  is_solvent?: boolean;
  solvency_ratio?: number;
  free_margin?: number;
  updated_at?: string;
  [key: string]: unknown;
}

/** Parse the stored value, whether it is an object or a JSON string. Unreadable values give {}. */
export function parseTreasuryStatus(value: unknown): TreasuryStatus {
  if (value === null || value === undefined) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      // A double-encoded string ("\"{...}\"") is unwrapped once more.
      return typeof parsed === "string" ? parseTreasuryStatus(parsed) : (parsed && typeof parsed === "object" ? parsed : {});
    } catch {
      return {};
    }
  }
  return typeof value === "object" ? (value as TreasuryStatus) : {};
}

/**
 * Broker heartbeats only report margin. Keep the solvency verdict agent-treasury computed and
 * update just the margin fields, instead of overwriting it with "solvent".
 */
export function withBrokerMargin(previous: unknown, freeMargin: number, nowIso: string): TreasuryStatus {
  const prev = parseTreasuryStatus(previous);
  return { ...prev, free_margin: freeMargin, margin_updated_at: nowIso };
}

/** True only when the stored status clearly says solvent enough to trade. Missing data is not solvent. */
export function treasuryAllowsTrading(value: unknown): boolean {
  const s = parseTreasuryStatus(value);
  if (s.is_solvent === false) return false;
  const ratio = Number(s.solvency_ratio);
  if (s.solvency_ratio !== undefined && Number.isFinite(ratio) && ratio < 1.0) return false;
  return s.is_solvent === true;
}

/**
 * agent-treasury's snapshot sets the solvency verdict. Keep the broker margin fields the
 * heartbeats (vps-poll, exness-history-sync) wrote, instead of overwriting them with the
 * treasury_accounts total.
 */
export function withSolvencyVerdict(
  previous: unknown,
  verdict: { is_solvent: boolean; solvency_ratio: number },
  nowIso: string,
): TreasuryStatus {
  const prev = parseTreasuryStatus(previous);
  return { ...prev, is_solvent: verdict.is_solvent, solvency_ratio: verdict.solvency_ratio, updated_at: nowIso };
}
