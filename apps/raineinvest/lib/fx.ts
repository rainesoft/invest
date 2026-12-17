// Exchange rates for Paystack charges. Paystack charges in Ghana cedis;
// wallets are kept in US dollars.

const RATE_URL = 'https://api.exchangerate-api.com/v4/latest/';

/** Currency Paystack charges in. */
export function paystackChargeCurrency(): string {
  return (process.env.PAYSTACK_CHARGE_CURRENCY || 'GHS').toUpperCase();
}

/**
 * Extra added on top of the market rate, as a fraction (0.02 = 2%).
 * Defaults to 0: customers pay the market rate.
 */
export function fxMarginFraction(): number {
  const margin = Number(process.env.FX_MARGIN_PCT ?? '0');
  if (!Number.isFinite(margin) || margin < 0 || margin > 0.1) {
    throw new Error('FX_MARGIN_PCT must be a fraction between 0 and 0.1');
  }
  return margin;
}

/**
 * Live rate: units of `to` per one unit of `from`, plus the margin.
 * Throws if no rate can be fetched: a deposit must never use a guessed rate.
 */
export async function chargeRate(from: string, to: string): Promise<number> {
  if (from === to) return 1;

  const res = await fetch(`${RATE_URL}${encodeURIComponent(from)}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Exchange rate service returned ${res.status}`);
  const data = await res.json();
  const rate = Number(data?.rates?.[to]);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`No ${from} to ${to} exchange rate available`);
  }
  return rate * (1 + fxMarginFraction());
}

/** Amount to charge, in the smallest unit of the charge currency. */
export function chargeAmountMinor(amount: number, rate: number): number {
  return Math.round(amount * rate * 100);
}
