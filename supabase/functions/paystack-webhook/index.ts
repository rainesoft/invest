import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.108.2";
import { safeEqual } from "../_shared/auth.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const paystackSecretKey = Deno.env.get("PAYSTACK_SECRET_KEY") ?? "";
// Paystack-managed plan (used by /api/checkout/subscribe). Charges for any other plan are ignored.
const alphaPlanCode = Deno.env.get("PAYSTACK_ALPHA_PLAN_CODE") ?? Deno.env.get("NEXT_PUBLIC_PAYSTACK_ALPHA_PLAN_CODE") ?? "";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Paystack signs the raw body with HMAC-SHA512 using the secret key.
async function verifyPaystackSignature(payload: string, signature: string): Promise<boolean> {
  if (!signature || !paystackSecretKey) return false;

  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(paystackSecretKey),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const signatureBuf = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(payload));
  const hashHex = Array.from(new Uint8Array(signatureBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");

  return safeEqual(hashHex, signature.toLowerCase());
}

function ok(body: Record<string, unknown> = { received: true }): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** Resolves the platform user for a Paystack customer: email first, then server-set metadata. */
async function findUserId(supabase: SupabaseClient, data: any): Promise<string | null> {
  const email = data?.customer?.email;
  if (email) {
    // Supabase Auth stores emails lower-cased.
    const { data: row, error } = await supabase.from("users").select("id").eq("email", String(email).toLowerCase()).maybeSingle();
    if (error) throw new Error(`User lookup failed: ${error.message}`);
    if (row?.id) return row.id;
  }

  const metaUserId = data?.metadata?.user_id;
  if (typeof metaUserId === "string" && UUID_RE.test(metaUserId)) {
    const { data: row, error } = await supabase.from("users").select("id").eq("id", metaUserId).maybeSingle();
    if (error) throw new Error(`User lookup failed: ${error.message}`);
    if (row?.id) return row.id;
  }

  return null;
}

/** Upgrades a user whose Paystack-managed plan subscription was charged or created. */
async function activatePlanSubscription(supabase: SupabaseClient, data: any): Promise<string> {
  const userId = await findUserId(supabase, data);
  if (!userId) return "USER_NOT_FOUND";

  const nextBillingDate = new Date();
  nextBillingDate.setDate(nextBillingDate.getDate() + 30);

  // Paystack bills plan subscriptions itself, so billing_amount_usd stays NULL:
  // process-recurring-billing must not charge these users a second time.
  const { error: subError } = await supabase
    .from("user_subscriptions")
    .upsert({
      user_id: userId,
      plan_tier: "pro",
      status: "active",
      paystack_customer_code: data?.customer?.customer_code ?? null,
      paystack_subscription_code: data?.subscription_code ?? null,
      billing_amount_usd: null,
      next_billing_date: nextBillingDate.toISOString(),
      cancel_at_period_end: false,
      updated_at: new Date().toISOString(),
    }, { onConflict: "user_id" });
  if (subError) throw new Error(`Failed to update user_subscriptions: ${subError.message}`);

  const { error: riskError } = await supabase
    .from("user_risk_settings")
    .update({ is_live_execution_enabled: true })
    .eq("user_id", userId);
  if (riskError) console.error("[Paystack] Failed to enable live execution", riskError);

  return "ACTIVATED";
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  try {
    const signature = req.headers.get("x-paystack-signature") ?? "";
    const rawBody = await req.text();

    if (!(await verifyPaystackSignature(rawBody, signature))) {
      console.error("[Paystack] Invalid or missing signature");
      return new Response("Invalid signature", { status: 401 });
    }

    const event = JSON.parse(rawBody);
    const data = event?.data ?? {};
    const reference: string = typeof data.reference === "string" ? data.reference : "";
    console.log(`[Paystack] Event ${event?.event} reference=${reference || "-"}`);

    const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

    if (event.event === "charge.success") {
      const paidMinor = Number.isSafeInteger(data.amount) ? data.amount : null;
      const currency = typeof data.currency === "string" ? data.currency : null;

      // 1. Wallet deposit (reference created server-side by /api/wallet/deposit)
      if (reference.startsWith("DEP-")) {
        const { data: result, error } = await supabase.rpc("confirm_deposit_payment", {
          p_reference: reference,
          p_paid_amount_minor: paidMinor,
          p_currency: currency,
        });
        if (error) throw new Error(`confirm_deposit_payment failed: ${error.message}`);
        if (result !== "CONFIRMED" && result !== "ALREADY_PROCESSED") {
          console.error(`[Paystack] Deposit ${reference} not credited: ${result} (paid ${paidMinor} ${currency})`);
        }
        return ok({ received: true, result });
      }

      // 2. Server-priced subscription checkout (reference created by /api/checkout/session)
      if (reference.startsWith("SUB-")) {
        const { data: result, error } = await supabase.rpc("activate_subscription_checkout", {
          p_reference: reference,
          p_paid_amount_minor: paidMinor,
          p_currency: currency,
          p_customer_code: data?.customer?.customer_code ?? null,
          p_auth_code: data?.authorization?.reusable ? data?.authorization?.authorization_code ?? null : null,
        });
        if (error) throw new Error(`activate_subscription_checkout failed: ${error.message}`);
        if (result !== "ACTIVATED" && result !== "ALREADY_PROCESSED") {
          console.error(`[Paystack] Subscription checkout ${reference} not activated: ${result} (paid ${paidMinor} ${currency})`);
        }
        return ok({ received: true, result });
      }

      // 3. Renewal charged by process-recurring-billing, which already updated the subscription.
      if (reference.startsWith("REN-")) {
        return ok({ received: true, result: "RENEWAL_ACKNOWLEDGED" });
      }

      // 4. Paystack-managed plan charge
      if (alphaPlanCode && data?.plan?.plan_code === alphaPlanCode) {
        const result = await activatePlanSubscription(supabase, data);
        console.log(`[Paystack] Plan charge ${reference}: ${result}`);
        return ok({ received: true, result });
      }

      console.warn(`[Paystack] Ignoring charge.success with unrecognised reference/plan: ${reference}`);
      return ok({ received: true, result: "IGNORED" });
    }

    if (event.event === "subscription.create") {
      if (alphaPlanCode && data?.plan?.plan_code === alphaPlanCode) {
        const result = await activatePlanSubscription(supabase, data);
        return ok({ received: true, result });
      }
      return ok({ received: true, result: "IGNORED" });
    }

    if (event.event === "subscription.disable" || event.event === "subscription.not_renew") {
      const userId = await findUserId(supabase, data);
      if (userId) {
        await supabase.from("user_subscriptions").update({
          plan_tier: "free",
          status: "canceled",
          updated_at: new Date().toISOString(),
        }).eq("user_id", userId);

        await supabase.from("user_risk_settings").update({ is_live_execution_enabled: false }).eq("user_id", userId);
        console.log(`[Paystack] Downgraded user ${userId} after ${event.event}`);
      }
      return ok();
    }

    // charge.failed and other events need no state change: failed renewals are
    // handled by process-recurring-billing, failed deposits stay PENDING_PAYMENT.
    return ok();
  } catch (err) {
    console.error("[Paystack] Webhook error:", err);
    // 500 makes Paystack retry; all handlers above are idempotent.
    return new Response("Webhook processing failed", { status: 500 });
  }
});
