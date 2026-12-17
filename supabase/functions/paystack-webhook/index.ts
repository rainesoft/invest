import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { safeEqual } from "../../../packages/core/auth.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const paystackSecretKey = Deno.env.get("PAYSTACK_SECRET_KEY")!;
// Price of the Pro plan in USD. The browser chooses what it charges, so the
// webhook checks the paid GHS amount against this server-side price.
const PRO_PRICE_USD = Number(Deno.env.get("PRO_PRICE_USD") ?? "19");
// Accept up to 5% below the expected GHS amount (exchange-rate drift between
// checkout and webhook).
const AMOUNT_TOLERANCE = 0.95;

async function usdToGhsRate(): Promise<number> {
  const res = await fetch("https://api.exchangerate-api.com/v4/latest/USD", { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`exchange rate HTTP ${res.status}`);
  const rate = Number((await res.json())?.rates?.GHS);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("no GHS rate");
  return rate;
}

/** Find the RaineInvest user for a Paystack event: metadata user_id if it matches the email, else the email. */
async function findInvestUser(supabase: any, data: any): Promise<{ id: string } | null> {
  const email = String(data?.customer?.email ?? "").trim().toLowerCase();
  if (!email) return null;
  const fields: any[] = data?.metadata?.custom_fields ?? [];
  const metaUserId = fields.find((f) => f?.variable_name === "user_id")?.value ?? data?.metadata?.user_id;
  if (metaUserId) {
    const { data: u } = await supabase.from("users").select("id, email").eq("id", String(metaUserId)).maybeSingle();
    if (u && String(u.email ?? "").toLowerCase() === email) return { id: u.id };
  }
  const { data: byEmail } = await supabase.from("users").select("id").ilike("email", email).limit(2);
  return byEmail && byEmail.length === 1 ? { id: byEmail[0].id } : null;
}

const isSubscriptionReference = (ref: unknown) => typeof ref === "string" && ref.startsWith("SUB-");

// Paystack verifies with HMAC SHA512
async function verifyPaystackSignature(payload: string, signature: string): Promise<boolean> {
  if (!signature || !paystackSecretKey) return false;
  
  // Deno Web Crypto API implementation of HMAC-SHA512
  const encoder = new TextEncoder();
  const keyBuf = encoder.encode(paystackSecretKey);
  
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBuf,
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"]
  );
  
  const payloadBuf = encoder.encode(payload);
  const signatureBuf = await crypto.subtle.sign("HMAC", cryptoKey, payloadBuf);
  
  // Convert ArrayBuffer to Hex String
  const hashArray = Array.from(new Uint8Array(signatureBuf));
  const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  
  return await safeEqual(hashHex, signature);
}

serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  try {
    const signature = req.headers.get('x-paystack-signature');
    const rawBody = await req.text();
    
    if (!signature) {
      return new Response('Missing signature', { status: 401 });
    }

    const isValid = await verifyPaystackSignature(rawBody, signature);
    
    if (!isValid) {
      console.error('Invalid Paystack signature');
      return new Response('Invalid signature', { status: 401 });
    }

    const event = JSON.parse(rawBody);
    console.log(`Received Paystack Event: ${event.event}`);

    // Create Supabase client with admin privileges to bypass RLS
    const supabase = createClient(supabaseUrl, supabaseServiceRoleKey, { db: { schema: 'invest' } });

    if (event.event === 'charge.success' && event.data.reference?.startsWith('DEP-')) {
      const reference = event.data.reference;
      console.log(`Processing successful deposit for reference: ${reference}`);
      
      // Check the payment against the recorded charge and credit the
      // wallet's ledger balance, all in one database transaction. Paystack
      // retries webhooks, so a repeat is answered 200 and changes nothing.
      // requested_amount is what we asked for, before any fee the customer
      // pays on top.
      const paidMinor = Number(event.data.requested_amount ?? event.data.amount);
      const { data: outcome, error: rpcError } = await supabase.rpc('mark_deposit_paid', {
        p_reference: reference,
        p_paid_currency: String(event.data.currency ?? ''),
        p_paid_amount_minor: Number.isSafeInteger(paidMinor) ? paidMinor : null,
      });

      if (rpcError) {
        console.error(`Could not record deposit ${reference}:`, rpcError.message);
        return new Response('Could not record deposit', { status: 500 });
      }
      if (outcome === 'not_found') {
        console.error(`Deposit request not found for reference: ${reference}`);
        return new Response('Deposit request not found', { status: 404 });
      }
      if (outcome === 'mismatch') {
        console.error(
          `Deposit ${reference}: paid ${event.data.currency} ${paidMinor} does not match the recorded charge. Marked PAYMENT_MISMATCH for review.`,
        );
      } else {
        console.log(`Deposit ${reference}: ${outcome}`);
      }

      return new Response(JSON.stringify({ received: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (event.event === 'charge.success' && isSubscriptionReference(event.data?.reference)) {
      const reference = event.data.reference;
      const user = await findInvestUser(supabase, event.data);
      if (!user) {
        console.warn(`Subscription payment ${reference}: no matching RaineInvest user. Needs manual review.`);
        return new Response(JSON.stringify({ received: true, upgraded: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      // The amount and currency come from the browser, so check them here.
      const currency = String(event.data.currency ?? '');
      const paidMinor = Number(event.data.requested_amount ?? event.data.amount);
      let rate: number;
      try {
        rate = await usdToGhsRate();
      } catch (e: any) {
        // Paystack retries non-2xx webhooks, so try again later rather than guess.
        console.error(`Subscription payment ${reference}: ${e.message}; asking Paystack to retry.`);
        return new Response('Exchange rate unavailable', { status: 503 });
      }
      const expectedMinor = Math.round(PRO_PRICE_USD * rate * 100);
      if (currency !== 'GHS' || !Number.isFinite(paidMinor) || paidMinor < expectedMinor * AMOUNT_TOLERANCE) {
        console.error(`Subscription payment ${reference}: paid ${currency} ${paidMinor}, expected GHS >= ${Math.round(expectedMinor * AMOUNT_TOLERANCE)}. Not upgrading; needs manual review.`);
        return new Response(JSON.stringify({ received: true, upgraded: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      const nextBillingDate = new Date();
      nextBillingDate.setDate(nextBillingDate.getDate() + 30);

      // Upsert: a user may not have a subscription row yet.
      const { error: upsertError } = await supabase
        .from('user_subscriptions')
        .upsert({
          user_id: user.id,
          plan_tier: 'pro',
          paystack_customer_code: event.data.customer?.customer_code ?? null,
          paystack_auth_code: event.data.authorization?.reusable ? event.data.authorization.authorization_code : null,
          billing_amount_usd: PRO_PRICE_USD,
          next_billing_date: nextBillingDate.toISOString(),
          status: 'active',
          updated_at: new Date().toISOString(),
        }, { onConflict: 'user_id' });
      if (upsertError) {
        console.error('Failed to upsert user_subscriptions', upsertError.message);
        return new Response('Could not record subscription', { status: 500 });
      }
      // Live execution is NOT switched on here: all orders go to one shared broker
      // account, so only an admin may enable it (see guard_live_trading_switches).
      console.log(`Subscription ${reference}: user ${user.id} upgraded to pro.`);
    } else if (event.event === 'charge.success') {
      // Not a deposit (DEP-) or subscription (SUB-) reference: record nothing.
      console.warn(`Ignoring charge.success with unrecognised reference ${event.data?.reference}`);
    } else if (
      event.event === 'subscription.disable' ||
      (event.event === 'charge.failed' && isSubscriptionReference(event.data?.reference))
    ) {
      const user = await findInvestUser(supabase, event.data);
      if (user) {
        await supabase.from('user_subscriptions').update({
          plan_tier: 'free',
          status: 'canceled',
          updated_at: new Date().toISOString()
        }).eq('user_id', user.id);

        // Turning live execution off is always safe.
        await supabase.from('user_risk_settings').update({
          is_live_execution_enabled: false
        }).eq('user_id', user.id);

        console.log(`Downgraded user ${user.id} to free tier and locked live execution.`);
      }
    }

    // You can handle other events here (e.g. subscription.disable, invoice.payment_failed)

    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

  } catch (err: any) {
    console.error('Webhook Error:', err.message);
    return new Response('Webhook Error', { status: 500 });
  }
});
