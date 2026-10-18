import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { requireUser } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse } from '@lib/api';
import { planPriceUsdSchema, usdGhsRateResponseSchema, usdToMinorUnits } from '@lib/validation';

export const dynamic = 'force-dynamic';

/** Matches the amountUSD the dashboard has always shown for the Alpha plan. */
const DEFAULT_ALPHA_PLAN_PRICE_USD = 19;
const CHECKOUT_CURRENCY = 'GHS';
const FX_URL = 'https://api.exchangerate-api.com/v4/latest/USD';
const FX_TIMEOUT_MS = 5_000;

function alphaPlanPriceUsd(): number | null {
  const raw = process.env.ALPHA_PLAN_PRICE_USD;
  if (raw === undefined || raw.trim() === '') return DEFAULT_ALPHA_PLAN_PRICE_USD;
  const parsed = planPriceUsdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Live USD->GHS quote. Returns null when unavailable: we never guess a rate. */
async function fetchUsdToGhsRate(): Promise<number | null> {
  try {
    const res = await fetch(FX_URL, {
      cache: 'no-store',
      signal: AbortSignal.timeout(FX_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error('[checkout/session] FX HTTP', res.status);
      return null;
    }
    const parsed = usdGhsRateResponseSchema.safeParse(await res.json());
    if (!parsed.success) {
      console.error('[checkout/session] FX response invalid:', parsed.error.issues);
      return null;
    }
    return parsed.data.rates.GHS;
  } catch (err) {
    console.error('[checkout/session] FX fetch failed:', err);
    return null;
  }
}

/**
 * Creates a server-priced subscription checkout. The browser only receives
 * the reference/amount to hand to Paystack; the paystack-webhook upgrades the
 * user only when a charge.success for this reference pays >= amount_minor in
 * the same currency.
 */
export async function POST(req: Request) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const user = auth.user;

  if (!user.email) {
    return NextResponse.json({ error: 'An email address is required to subscribe' }, { status: 400 });
  }

  const amountUsd = alphaPlanPriceUsd();
  if (amountUsd === null) {
    return errorResponse('checkout/session', 'ALPHA_PLAN_PRICE_USD is invalid', 'Checkout is not configured');
  }

  const rate = await fetchUsdToGhsRate();
  if (rate === null) {
    return NextResponse.json(
      { error: 'Pricing is temporarily unavailable. Please try again shortly.' },
      { status: 503 },
    );
  }

  try {
    const reference = `SUB-${crypto.randomUUID()}`;
    const amountMinor = usdToMinorUnits(amountUsd, rate);

    const { error } = await supabaseAdmin().from('subscription_checkouts').insert({
      reference,
      user_id: user.id,
      plan: 'alpha',
      amount_usd: amountUsd,
      amount_minor: amountMinor,
      currency: CHECKOUT_CURRENCY,
      status: 'PENDING',
    });

    if (error) return errorResponse('checkout/session', error, 'Failed to start checkout');

    return NextResponse.json({
      reference,
      amount_minor: amountMinor,
      currency: CHECKOUT_CURRENCY,
      email: user.email,
      amount_usd: amountUsd,
    });
  } catch (err) {
    return errorResponse('checkout/session', err, 'Failed to start checkout');
  }
}
