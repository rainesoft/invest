/**
 * Request validation schemas. Keep this file free of path aliases and
 * server-only imports so it can be unit-tested directly with `node --test`.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

export const CURRENCIES = ['USD', 'NGN', 'GHS'] as const;
export type Currency = (typeof CURRENCIES)[number];
export const currencySchema = z.enum(CURRENCIES);

/** Per-transaction ceilings (major units). Guards against fat-finger / abuse. */
export const MAX_AMOUNT_BY_CURRENCY: Record<Currency, number> = {
  USD: 1_000_000,
  GHS: 15_000_000,
  NGN: 1_500_000_000,
};

export const uuidSchema = z.string().uuid();

/** True when `value` has at most two digits after the decimal point. */
export function hasAtMostTwoDecimals(value: number): boolean {
  // String(n) is exact for the magnitudes we accept (1e-6 .. 1e21); anything
  // rendered in exponent form (e.g. 1e-7) is rejected, which is what we want.
  return /^\d+(\.\d{1,2})?$/.test(String(value));
}

export const moneyAmountSchema = z
  .number({ required_error: 'Amount is required', invalid_type_error: 'Amount must be a number' })
  .finite('Amount must be a finite number')
  .positive('Amount must be greater than zero')
  .max(Math.max(...Object.values(MAX_AMOUNT_BY_CURRENCY)), 'Amount is too large')
  .refine(hasAtMostTwoDecimals, 'Amount may have at most 2 decimal places');

function enforceCurrencyCeiling(
  value: { amount: number; currency: Currency },
  ctx: z.RefinementCtx,
) {
  const max = MAX_AMOUNT_BY_CURRENCY[value.currency];
  if (value.amount > max) {
    ctx.addIssue({
      code: z.ZodIssueCode.too_big,
      path: ['amount'],
      maximum: max,
      inclusive: true,
      type: 'number',
      message: `Amount exceeds the maximum of ${max} ${value.currency}`,
    });
  }
}

/** Converts a validated major-unit amount (max 2dp) to integer minor units. */
export function toMinorUnits(amount: number): number {
  return Math.round(amount * 100);
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

export const depositRequestSchema = z
  .object({
    amount: moneyAmountSchema,
    currency: currencySchema,
  })
  .superRefine(enforceCurrencyCeiling);
export type DepositRequest = z.infer<typeof depositRequestSchema>;

export const withdrawalDestinationSchema = z
  .object({
    // Paystack transfer recipient code, e.g. RCP_1a2b3c4d5e
    recipient_code: z
      .string({ required_error: 'Recipient code is required' })
      .trim()
      .regex(/^RCP_[A-Za-z0-9]{1,64}$/, 'Invalid Paystack recipient code'),
  })
  .strict();

export const withdrawalRequestSchema = z
  .object({
    amount: moneyAmountSchema,
    currency: currencySchema,
    walletId: uuidSchema,
    destination: withdrawalDestinationSchema,
  })
  .superRefine(enforceCurrencyCeiling);
export type WithdrawalRequest = z.infer<typeof withdrawalRequestSchema>;

// ---------------------------------------------------------------------------
// User risk settings
// ---------------------------------------------------------------------------

export const BROKERS = ['ALPACA', 'METAAPI', 'MT5_VPS'] as const;
export const SIGNAL_TIERS = ['S-Tier', 'A-Tier', 'B-Tier', 'C-Tier'] as const;

/** HTML number inputs post strings; accept numeric strings but nothing else. */
const numeric = (min: number, max: number) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v),
    z.number({ invalid_type_error: 'Must be a number' }).finite('Must be a finite number').min(min).max(max),
  );

/** Empty string means "leave unchanged" (secrets are never sent back to the UI). */
const optionalSecret = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().trim().max(256).optional(),
);

/**
 * Fields a user may change on their own user_risk_settings row. Anything not
 * listed (is_admin, is_master_account, telegram_chat_id, meta_api_*, ...) is
 * stripped. high_water_mark_equity is accepted only as a reset to 0 (the
 * "Reset Drawdown Breaker" action); other values are dropped.
 */
export const settingsUpdateSchema = z.object({
  portfolio_capital: numeric(0, 1_000_000_000).optional(),
  risk_per_trade_pct: numeric(0.001, 0.2).optional(),
  max_portfolio_heat_pct: numeric(0.01, 1).optional(),
  max_drawdown_pct: numeric(0.01, 1).optional(),
  max_spread_points: numeric(0, 1000).optional(),
  max_volume_per_trade: numeric(0.01, 1000).optional(),
  active_broker: z.enum(BROKERS).optional(),
  alpaca_key: optionalSecret,
  alpaca_secret: optionalSecret,
  is_live_execution_enabled: z.boolean().optional(),
  auto_trade_enabled: z.boolean().optional(),
  sync_trailing_stops: z.boolean().optional(),
  auto_trade_tiers: z.array(z.enum(SIGNAL_TIERS)).max(SIGNAL_TIERS.length).optional(),
  use_partial_profit_taking: z.boolean().optional(),
  // Only a reset to 0 is forwarded; any other value is dropped.
  high_water_mark_equity: numeric(0, 1_000_000_000_000)
    .optional()
    .transform((v) => (v === 0 ? 0 : undefined)),
});
export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>;

export const settingsActionSchema = z.object({
  action: z.enum(['generate_telegram_link_token', 'disconnect_telegram']),
});

// ---------------------------------------------------------------------------
// Billing / subscriptions
// ---------------------------------------------------------------------------

export const couponRequestSchema = z.object({
  couponCode: z
    .string({ required_error: 'Coupon code is required' })
    .trim()
    .min(1, 'Coupon code is required')
    .max(64, 'Invalid coupon code')
    .regex(/^[A-Za-z0-9_-]+$/, 'Invalid coupon code')
    .transform((s) => s.toUpperCase()),
});

export const billingUpdateSchema = z.object({ cancel: z.boolean() });

/** Server-side plan price (USD). */
export const planPriceUsdSchema = z.coerce.number().finite().positive().max(100_000);

/** Shape of https://api.exchangerate-api.com/v4/latest/USD (only what we use). */
export const usdGhsRateResponseSchema = z.object({
  rates: z.object({
    // Sanity bounds: reject obviously broken quotes rather than charging them.
    GHS: z.number().finite().gt(1).lt(1000),
  }),
});

/** USD price -> integer minor units (pesewas) of the target currency. */
export function usdToMinorUnits(amountUsd: number, rate: number): number {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) throw new Error('Invalid USD amount');
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('Invalid exchange rate');
  return Math.round(amountUsd * rate * 100);
}

// ---------------------------------------------------------------------------
// Admin / trading ops
// ---------------------------------------------------------------------------

export const depositApprovalSchema = z.object({ requestId: uuidSchema });

export const OPPORTUNITY_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'EXPIRED'] as const;
export const opportunityStatusSchema = z.object({ status: z.enum(OPPORTUNITY_STATUSES) });

export const opportunityRejectSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export const researchRequestSchema = z.object({
  symbol: z
    .string({ required_error: 'Symbol is required' })
    .trim()
    .regex(/^[A-Za-z0-9._-]{1,20}$/, 'Invalid symbol'),
  timeframe: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{1,10}$/, 'Invalid timeframe')
    .optional(),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Short, client-safe description of the first validation issue. */
export function describeZodError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'Invalid request';
  const path = issue.path.join('.');
  return path ? `${path}: ${issue.message}` : issue.message;
}
