/**
 * Contract sizes and the capital-fit note (signal/trade separation, 27 Dec 2026). Pure: no I/O,
 * no dependencies (runs under Deno and Node >= 22.18). agent-risk.ts re-exports these.
 */

export const ASSET_CONTRACT_SIZES: Record<string, number> = {
  XAGUSD: 5000,
  UKOIL: 1000,
  USOIL: 1000,
  XAUUSD: 100,
  US30: 1,
  NAS100: 1,
  SPX500: 1,
  GER30: 1,
  BTCUSD: 1,
  ETHUSD: 1,
  EURUSD: 100000,
  GBPUSD: 100000,
  USDJPY: 100000,
  AUDUSD: 100000,
  NZDUSD: 100000,
  USDCAD: 100000,
  USDCHF: 100000,
  EURJPY: 100000,
  GBPJPY: 100000,
  CADJPY: 100000,
  AUDJPY: 100000,
};

/** Dollar value of a 1.00 price move on one standard lot (0.01 lot is a hundredth of this). */
export function pointValueUsd(symbol: string, price: number): number {
  const contractSize = ASSET_CONTRACT_SIZES[symbol] || 1;
  if (symbol.endsWith("JPY") && price > 0) return contractSize / price;
  // Profit is paid in CHF/CAD: convert to dollars.
  if ((symbol === "USDCHF" || symbol === "USDCAD") && price > 0) return contractSize / price;
  if (symbol === "GER30") return contractSize * 1.1;
  return contractSize;
}

export interface CapitalFit {
  /** Dollars lost at the stop with the 0.01 minimum lot. */
  risk_usd_min_lot: number;
  /** Smallest account that can take the signal at this risk per trade. */
  min_account_usd: number;
  /** The owner's per-trade cap, for reference. */
  owner_cap_usd: number;
  owner_fits: boolean;
  risk_pct: number;
}

/**
 * Signal/trade separation (27 Dec 2026). A signal is judged on its quality; whether a given
 * account can take it is agent-trade's decision. Agents attach this note to each signal instead
 * of rejecting setups that only the owner's account is too small for.
 */
export function capitalFit(symbol: string, entry: number, stop: number, ownerCapital: number, riskPct: number): CapitalFit {
  const risk = Math.abs(entry - stop) * 0.01 * pointValueUsd(symbol, entry);
  const pct = riskPct > 0 ? riskPct : 0.02;
  const cap = ownerCapital * pct;
  return {
    risk_usd_min_lot: Number(risk.toFixed(2)),
    min_account_usd: Math.ceil(Number((risk / pct).toFixed(4))),
    owner_cap_usd: Number(cap.toFixed(2)),
    owner_fits: risk <= cap + 0.01,
    risk_pct: pct,
  };
}

/** One line for the signal text, e.g. "Needs an account of about $1,250 at 2% risk (0.01 lot risks $24.97)." */
export function capitalFitNote(f: CapitalFit): string {
  return `Needs an account of about $${f.min_account_usd.toLocaleString("en-US")} at ${(f.risk_pct * 100).toFixed(0)}% risk (0.01 lot risks $${f.risk_usd_min_lot.toFixed(2)}).`;
}

