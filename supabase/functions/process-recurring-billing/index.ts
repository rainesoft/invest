import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

import { safeEqual } from "../../../packages/core/auth.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const paystackSecretKey = Deno.env.get("PAYSTACK_SECRET_KEY")!;

serve(async (req) => {
  // Add simple auth if called externally, but pg_cron typically calls via internal bypass
  // We'll enforce a service role key in the authorization header
  const authHeader = req.headers.get('Authorization');
  const cronSecret = Deno.env.get('CRON_SECRET');
  const authorized =
    (await safeEqual(req.headers.get('x-cron-secret'), cronSecret)) ||
    (await safeEqual(authHeader, `Bearer ${supabaseServiceRoleKey}`));
  if (!authorized) {
    return new Response('Unauthorized', { status: 401 });
  }

  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey, { db: { schema: 'invest' } });

  try {
    // 1. Fetch live USD -> GHS rate. Without one, charge nobody this run:
    // a guessed rate would over- or under-charge every subscriber. The next
    // run tries again.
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

    // 2. Query due subscriptions
    const { data: subscriptions, error: subError } = await supabase
      .from('user_subscriptions')
      .select('*')
      .eq('status', 'active')
      .not('paystack_auth_code', 'is', null)
      .not('billing_amount_usd', 'is', null)
      .lte('next_billing_date', new Date().toISOString());

    if (subError) throw subError;

    if (!subscriptions || subscriptions.length === 0) {
      return new Response(JSON.stringify({ message: "No subscriptions due for billing." }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // 3. Process each subscription
    let successCount = 0;
    let failCount = 0;

    for (const sub of subscriptions) {
      try {
        if (sub.cancel_at_period_end) {
          console.log(`Processing end-of-period cancellation for user ${sub.user_id}`);
          
          await supabase
            .from('user_subscriptions')
            .update({ status: 'canceled', plan_tier: 'free' })
            .eq('id', sub.id);
            
          await supabase
            .from('user_risk_settings')
            .update({ is_live_execution_enabled: false })
            .eq('user_id', sub.user_id);
            
          successCount++;
          continue;
        }

        // Fetch user email
        const { data: userResp, error: userError } = await supabase.auth.admin.getUserById(sub.user_id);
        if (userError || !userResp.user?.email) throw new Error("Could not fetch user email");

        const email = userResp.user.email;
        const amountPesewas = Math.round(sub.billing_amount_usd * exchangeRate * 100);

        // Charge Authorization via Paystack
        const chargeRes = await fetch('https://api.paystack.co/transaction/charge_authorization', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${paystackSecretKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            authorization_code: sub.paystack_auth_code,
            email: email,
            amount: amountPesewas,
            currency: 'GHS',
            // One reference per subscription per billing month: Paystack rejects a
            // duplicate reference, so a retry or overlapping run can't charge twice.
            reference: `SUB-${sub.id}-${new Date().toISOString().slice(0, 7)}`,
          })
        });

        const chargeData = await chargeRes.json();

        if (chargeData.status && chargeData.data.status === 'success') {
          // Success! Bump the next billing date by 30 days
          const nextDate = new Date();
          nextDate.setDate(nextDate.getDate() + 30);
          
          await supabase
            .from('user_subscriptions')
            .update({ next_billing_date: nextDate.toISOString() })
            .eq('id', sub.id);
            
          successCount++;
        } else {
          // Charge failed, mark past due
          await supabase
            .from('user_subscriptions')
            .update({ status: 'past_due', plan_tier: 'free' })
            .eq('id', sub.id);
          await supabase
            .from('user_risk_settings')
            .update({ is_live_execution_enabled: false })
            .eq('user_id', sub.user_id);
            
          failCount++;
          console.error(`Charge failed for ${email}:`, chargeData);
        }
      } catch (err: any) {
        console.error(`Error processing subscription ${sub.id}:`, err);
        failCount++;
      }
    }

    return new Response(JSON.stringify({ 
      processed: subscriptions.length, 
      success: successCount, 
      failed: failCount 
    }), {
      headers: { "Content-Type": "application/json" },
    });

  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), { 
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
