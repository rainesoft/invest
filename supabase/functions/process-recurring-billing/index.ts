import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { isCronRequest, isServiceRoleRequest, unauthorized } from "../_shared/auth.ts";
import { fetchWithTimeout } from "../_shared/http.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const paystackSecretKey = Deno.env.get("PAYSTACK_SECRET_KEY") ?? "";

// Sanity bounds for the USD -> GHS rate; outside them we refuse to bill rather than mis-charge.
const MIN_GHS_PER_USD = 5;
const MAX_GHS_PER_USD = 50;

async function fetchUsdGhsRate(): Promise<number | null> {
  try {
    const res = await fetchWithTimeout("https://api.exchangerate-api.com/v4/latest/USD", {}, 10_000);
    if (!res.ok) return null;
    const data = await res.json();
    const rate = Number(data?.rates?.GHS);
    return Number.isFinite(rate) && rate >= MIN_GHS_PER_USD && rate <= MAX_GHS_PER_USD ? rate : null;
  } catch (e) {
    console.error("[Billing] Failed to fetch exchange rate", e);
    return null;
  }
}

Deno.serve(async (req) => {
  if (!isServiceRoleRequest(req) && !isCronRequest(req)) {
    return unauthorized();
  }

  const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

  try {
    // 1. Query due subscriptions
    const { data: subscriptions, error: subError } = await supabase
      .from("user_subscriptions")
      .select("id")
      .eq("status", "active")
      .lte("next_billing_date", new Date().toISOString());

    if (subError) throw subError;

    if (!subscriptions || subscriptions.length === 0) {
      return new Response(JSON.stringify({ message: "No subscriptions due for billing." }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // Billing without a trustworthy rate would mis-charge; skip the run instead.
    const exchangeRate = await fetchUsdGhsRate();

    let successCount = 0;
    let failCount = 0;
    let skippedCount = 0;

    for (const { id } of subscriptions) {
      try {
        // 2. Claim the row so overlapping runs cannot bill it twice
        const { data: claimed, error: claimError } = await supabase.rpc("claim_subscription_for_billing", {
          p_subscription_id: id,
        });
        if (claimError) throw claimError;
        const sub = Array.isArray(claimed) ? claimed[0] : null;
        if (!sub) {
          skippedCount++;
          continue;
        }

        if (sub.cancel_at_period_end) {
          console.log(`[Billing] End-of-period cancellation for user ${sub.user_id}`);
          await supabase
            .from("user_subscriptions")
            .update({ status: "canceled", plan_tier: "free", billing_locked_at: null })
            .eq("id", sub.id);
          await supabase.from("user_risk_settings").update({ is_live_execution_enabled: false }).eq("user_id", sub.user_id);
          successCount++;
          continue;
        }

        // Paystack-managed plans (billing_amount_usd NULL) and users without a saved card are not billed here.
        if (!sub.paystack_auth_code || sub.billing_amount_usd == null) {
          await supabase.from("user_subscriptions").update({ billing_locked_at: null }).eq("id", sub.id);
          skippedCount++;
          continue;
        }

        if (exchangeRate === null) {
          await supabase.from("user_subscriptions").update({ billing_locked_at: null }).eq("id", sub.id);
          skippedCount++;
          continue;
        }

        const { data: userResp, error: userError } = await supabase.auth.admin.getUserById(sub.user_id);
        if (userError || !userResp.user?.email) throw new Error("Could not fetch user email");

        const amountPesewas = Math.round(Number(sub.billing_amount_usd) * exchangeRate * 100);
        // Deterministic per billing period: Paystack rejects a duplicate reference, so a
        // crash after charging but before updating next_billing_date cannot double-charge.
        const period = new Date(sub.next_billing_date).toISOString().slice(0, 10).replaceAll("-", "");
        const reference = `REN-${sub.id}-${period}`;

        const chargeRes = await fetchWithTimeout("https://api.paystack.co/transaction/charge_authorization", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${paystackSecretKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            authorization_code: sub.paystack_auth_code,
            email: userResp.user.email,
            amount: amountPesewas,
            currency: "GHS",
            reference,
            metadata: { user_id: sub.user_id, subscription_id: sub.id, billing_amount_usd: sub.billing_amount_usd },
          }),
        }, 30_000);

        const chargeData = await chargeRes.json();
        const chargeStatus = chargeData?.data?.status;

        if (chargeData?.status && chargeStatus === "success") {
          const nextDate = new Date();
          nextDate.setDate(nextDate.getDate() + 30);

          const { error: updateError } = await supabase
            .from("user_subscriptions")
            .update({ next_billing_date: nextDate.toISOString(), billing_locked_at: null })
            .eq("id", sub.id);
          if (updateError) {
            // Lock is left in place; the deterministic reference prevents a second charge on retry.
            throw new Error(`Charged ${reference} but failed to advance next_billing_date: ${updateError.message}`);
          }
          successCount++;
        } else if (chargeStatus === "send_otp" || chargeStatus === "pending" || chargeStatus === "ongoing") {
          // Not a failure yet; keep the lock so this period isn't re-charged and let the next run reconcile.
          console.warn(`[Billing] Charge ${reference} is ${chargeStatus}; will retry after the lock expires`);
          skippedCount++;
        } else {
          await supabase
            .from("user_subscriptions")
            .update({ status: "past_due", billing_locked_at: null })
            .eq("id", sub.id);
          failCount++;
          console.error(`[Billing] Charge failed for subscription ${sub.id}:`, chargeData?.message ?? chargeStatus);
        }
      } catch (err) {
        console.error(`[Billing] Error processing subscription ${id}:`, err);
        failCount++;
      }
    }

    return new Response(JSON.stringify({
      processed: subscriptions.length,
      success: successCount,
      failed: failCount,
      skipped: skippedCount,
      rate_available: exchangeRate !== null,
    }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("[Billing] Run failed:", err);
    return new Response(JSON.stringify({ error: "Billing run failed" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
