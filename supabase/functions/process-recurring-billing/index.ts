import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

import { safeEqual } from "../../../packages/core/auth.ts";
import { chargeOutcome, nextBillingDate, renewalReference, type ChargeOutcome } from "../../../packages/core/billing.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const paystackSecretKey = Deno.env.get("PAYSTACK_SECRET_KEY")!;
const PAYSTACK = "https://api.paystack.co";

// Charges Pro subscriptions that are due, once a day (cron invest-recurring-billing).
//
// Safe to run more than once: each billing period has its own Paystack reference
// (renewalReference), and before charging we look that reference up. A period that was already
// paid is only recorded, a charge still in progress is left alone, and Paystack itself rejects a
// second charge with the same reference. Only a definite failure downgrades the customer.

async function paystack(path: string, init: RequestInit = {}): Promise<{ httpStatus: number; body: any }> {
  const res = await fetch(`${PAYSTACK}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${paystackSecretKey}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => null);
  return { httpStatus: res.status, body };
}

/** Status of an earlier charge with this reference, or null if Paystack has none. */
async function existingCharge(reference: string): Promise<ChargeOutcome | null> {
  const { httpStatus, body } = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
  if (body?.status === true && body.data) return chargeOutcome(body.data.status);
  // Paystack answers an unknown reference with 400/404 and status false.
  if ((httpStatus === 400 || httpStatus === 404) && body?.status === false) return null;
  throw new Error(`Paystack verify returned HTTP ${httpStatus}`);
}

serve(async (req) => {
  const authHeader = req.headers.get('Authorization');
  const cronSecret = Deno.env.get('CRON_SECRET');
  const authorized =
    (await safeEqual(req.headers.get('x-cron-secret'), cronSecret)) ||
    (await safeEqual(authHeader, `Bearer ${supabaseServiceRoleKey}`));
  if (!authorized) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (!paystackSecretKey) {
    return new Response(JSON.stringify({ error: 'PAYSTACK_SECRET_KEY is not set' }), { status: 500 });
  }

  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey, { db: { schema: 'invest' } });
  const now = new Date();

  const downgrade = async (sub: any, status: 'past_due' | 'canceled' | 'expired') => {
    // Conditional on the due date we read, so a payment recorded meanwhile (webhook) wins.
    const { data } = await supabase
      .from('user_subscriptions')
      .update({ status, plan_tier: 'free', updated_at: now.toISOString() })
      .eq('id', sub.id)
      .eq('next_billing_date', sub.next_billing_date)
      .select('id');
    if (data?.length) {
      // Turning live execution off is always safe.
      await supabase.from('user_risk_settings').update({ is_live_execution_enabled: false }).eq('user_id', sub.user_id);
    }
    return Boolean(data?.length);
  };

  const recordPaid = async (sub: any) => {
    await supabase
      .from('user_subscriptions')
      .update({ next_billing_date: nextBillingDate(sub.next_billing_date, now), status: 'active', updated_at: now.toISOString() })
      .eq('id', sub.id)
      .eq('next_billing_date', sub.next_billing_date);
  };

  try {
    // 1. Live USD -> GHS rate. Without one, charge nobody this run: a guessed rate would
    // over- or under-charge every subscriber. The next run tries again.
    let exchangeRate: number;
    try {
      const res = await fetch('https://api.exchangerate-api.com/v4/latest/USD', {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      exchangeRate = Number(data?.rates?.GHS);
      if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) throw new Error('No GHS rate in response');
    } catch (e) {
      console.error('No USD to GHS exchange rate; skipping this billing run.', e);
      return new Response(JSON.stringify({ skipped: true, reason: 'exchange rate unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 2. Pro subscriptions that are due. Rows without a billing date (e.g. accounts an admin
    // made Pro by hand) are never billed or expired here.
    const { data: subscriptions, error: subError } = await supabase
      .from('user_subscriptions')
      .select('id, user_id, plan_tier, status, paystack_auth_code, billing_amount_usd, next_billing_date, cancel_at_period_end')
      .eq('status', 'active')
      .eq('plan_tier', 'pro')
      .not('next_billing_date', 'is', null)
      .lte('next_billing_date', now.toISOString());
    if (subError) throw subError;

    const counts = { due: subscriptions?.length ?? 0, renewed: 0, already_paid: 0, pending: 0, failed: 0, canceled: 0, expired: 0, errors: 0 };

    for (const sub of subscriptions ?? []) {
      try {
        if (sub.cancel_at_period_end) {
          if (await downgrade(sub, 'canceled')) counts.canceled++;
          continue;
        }

        // No reusable card (mobile money, bank transfer, or a coupon trial): nothing to charge.
        // The period has ended, so drop to free; the customer can pay again from the dashboard.
        const amountUsd = Number(sub.billing_amount_usd);
        if (!sub.paystack_auth_code || !Number.isFinite(amountUsd) || amountUsd <= 0) {
          if (await downgrade(sub, 'expired')) counts.expired++;
          continue;
        }

        const reference = renewalReference(sub.id, sub.next_billing_date);

        // An earlier run (or a retry) may already have charged this period.
        const earlier = await existingCharge(reference);
        if (earlier === 'paid') { await recordPaid(sub); counts.already_paid++; continue; }
        if (earlier === 'pending') { counts.pending++; continue; }
        if (earlier === 'failed') { if (await downgrade(sub, 'past_due')) counts.failed++; continue; }

        const { data: userResp, error: userError } = await supabase.auth.admin.getUserById(sub.user_id);
        if (userError || !userResp.user?.email) throw new Error('Could not fetch user email');

        const { httpStatus, body } = await paystack('/transaction/charge_authorization', {
          method: 'POST',
          body: JSON.stringify({
            authorization_code: sub.paystack_auth_code,
            email: userResp.user.email,
            amount: Math.round(amountUsd * exchangeRate * 100),
            currency: 'GHS',
            reference,
          }),
        });

        if (body?.status !== true || !body.data) {
          // Not a decline: Paystack refused the request or answered badly. Leave the customer
          // alone; the next run looks the reference up and settles it.
          console.error(`Subscription ${sub.id}: charge request not accepted (HTTP ${httpStatus}): ${body?.message ?? 'no message'}`);
          counts.errors++;
          continue;
        }

        const outcome = chargeOutcome(body.data.status);
        if (outcome === 'paid') {
          await recordPaid(sub);
          counts.renewed++;
        } else if (outcome === 'pending') {
          counts.pending++;
        } else {
          console.error(`Subscription ${sub.id}: charge declined (${body.data.gateway_response ?? body.data.status}).`);
          if (await downgrade(sub, 'past_due')) counts.failed++;
        }
      } catch (err: any) {
        console.error(`Error processing subscription ${sub.id}:`, err?.message ?? err);
        counts.errors++;
      }
    }

    return new Response(JSON.stringify(counts), { headers: { "Content-Type": "application/json" } });
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
