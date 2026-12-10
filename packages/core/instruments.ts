/**
 * Instrument metadata and point-value math shared by the execution desk and the research agents.
 *
 * Point value = USD P&L of a 1.0 price-unit move on 1.0 lot. Dollar risk of a position is
 *   |entry - stop| * lots * pointValueUsd
 */

/** Units of the base asset per 1.0 lot. Unknown symbols are deliberately absent: callers must reject them. */
export const CONTRACT_SIZES: Readonly<Record<string, number>> = {
  // Energy / metals
  UKOIL: 1000, USOIL: 1000, XAUUSD: 100, XAGUSD: 5000,
  // Indices (CFD: 1 lot = 1 contract per index point, JP225 = 100 JPY per point)
  US30: 1, NAS100: 1, SPX500: 1, GER30: 1, JP225: 100,
  // Crypto
  BTCUSD: 1, ETHUSD: 1,
  // FX
  EURUSD: 100000, GBPUSD: 100000, AUDUSD: 100000, NZDUSD: 100000,
  USDJPY: 100000, USDCAD: 100000, USDCHF: 100000,
  EURJPY: 100000, GBPJPY: 100000, CADJPY: 100000, AUDJPY: 100000, EURGBP: 100000,
  // US equities (CFD: 1 lot = 1 share)
  AAPL: 1, MSFT: 1, NVDA: 1, AMZN: 1, TSLA: 1, META: 1, GOOGL: 1,
};

/** Currency the instrument is quoted (and settles P&L) in. */
const NON_FX_QUOTE_CURRENCY: Readonly<Record<string, string>> = {
  UKOIL: "USD", USOIL: "USD", XAUUSD: "USD", XAGUSD: "USD",
  US30: "USD", NAS100: "USD", SPX500: "USD", GER30: "EUR", JP225: "JPY",
  BTCUSD: "USD", ETHUSD: "USD",
  AAPL: "USD", MSFT: "USD", NVDA: "USD", AMZN: "USD", TSLA: "USD", META: "USD", GOOGL: "USD",
};

/**
 * Conversion rates used when no live quote is available. Each is biased so that the computed
 * point value is HIGHER than reality (i.e. risk is over-estimated and size comes out smaller):
 * a low USDJPY and high EURUSD/GBPUSD.
 * TODO: replace with live quotes everywhere sizing happens (agent-trade already passes live rates).
 */
export const CONSERVATIVE_FALLBACK_RATES = {
  USDJPY: 130,
  EURUSD: 1.25,
  GBPUSD: 1.45,
} as const;

export interface ConversionRates {
  USDJPY?: number | null;
  EURUSD?: number | null;
  GBPUSD?: number | null;
}

export interface PointValueResult {
  pointValueUsd: number;
  /** True when a conservative fallback conversion rate was used instead of a live quote. */
  usedFallbackRate: boolean;
}

export function getContractSize(symbol: string): number | null {
  const size = CONTRACT_SIZES[(symbol || "").toUpperCase()];
  return typeof size === "number" && size > 0 ? size : null;
}

export function getQuoteCurrency(symbol: string): string | null {
  const upper = (symbol || "").toUpperCase();
  if (NON_FX_QUOTE_CURRENCY[upper]) return NON_FX_QUOTE_CURRENCY[upper];
  if (/^[A-Z]{6}$/.test(upper) && CONTRACT_SIZES[upper]) return upper.slice(3);
  return null;
}

function positive(n: unknown): number | null {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * USD value of a 1.0 price-unit move on 1.0 lot of `symbol`, or null when the instrument is
 * unknown or cannot be converted to USD (callers must then refuse to size the trade).
 *
 * @param price current/entry price of `symbol` itself (needed for USD-base pairs like USDCAD).
 * @param rates live conversion quotes; missing ones fall back to CONSERVATIVE_FALLBACK_RATES.
 */
export function pointValueUsdPerLot(
  symbol: string,
  price: number,
  rates: ConversionRates = {},
): PointValueResult | null {
  const upper = (symbol || "").toUpperCase();
  const contractSize = getContractSize(upper);
  const quote = getQuoteCurrency(upper);
  if (contractSize === null || quote === null) return null;

  if (quote === "USD") {
    return { pointValueUsd: contractSize, usedFallbackRate: false };
  }

  const base = /^[A-Z]{6}$/.test(upper) ? upper.slice(0, 3) : null;

  // USD-base pairs (USDJPY, USDCAD, USDCHF): P&L is in the quote currency, convert at the pair's own price.
  if (base === "USD") {
    const px = positive(price);
    if (px === null) return null;
    return { pointValueUsd: contractSize / px, usedFallbackRate: false };
  }

  if (quote === "JPY") {
    const live = positive(rates.USDJPY);
    const usdjpy = live ?? CONSERVATIVE_FALLBACK_RATES.USDJPY;
    return { pointValueUsd: contractSize / usdjpy, usedFallbackRate: live === null };
  }
  if (quote === "EUR") {
    const live = positive(rates.EURUSD);
    const eurusd = live ?? CONSERVATIVE_FALLBACK_RATES.EURUSD;
    return { pointValueUsd: contractSize * eurusd, usedFallbackRate: live === null };
  }
  if (quote === "GBP") {
    const live = positive(rates.GBPUSD);
    const gbpusd = live ?? CONSERVATIVE_FALLBACK_RATES.GBPUSD;
    return { pointValueUsd: contractSize * gbpusd, usedFallbackRate: live === null };
  }

  // Any other quote currency (AUD, NZD, CAD/CHF crosses, ...) needs a conversion we do not have.
  return null;
}
