// One price for the Pro (signals) plan, shared by the landing page, the dashboard checkout,
// the server checkout route and the coupon trial. The web deploy copies the PRO_PRICE_USD
// GitHub variable here as NEXT_PUBLIC_PRO_PRICE_USD; the Paystack webhook reads PRO_PRICE_USD,
// and both default to the same value.
const DEFAULT_PRO_PRICE_USD = 19;

export function parseProPrice(raw: string | undefined): number {
  const price = Number(raw);
  return Number.isFinite(price) && price > 0 ? price : DEFAULT_PRO_PRICE_USD;
}

export const PRO_PRICE_USD = parseProPrice(process.env.NEXT_PUBLIC_PRO_PRICE_USD);
export const PRO_PLAN_NAME = 'Pro Signals';
