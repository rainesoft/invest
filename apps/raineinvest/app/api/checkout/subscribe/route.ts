import { NextResponse } from 'next/server';
import { supabaseServer } from '@lib/supabase-server';
import { chargeAmountMinor, chargeRate, paystackChargeCurrency } from '@lib/fx';
import { PRO_PRICE_USD } from '@lib/pricing';

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY!;

// The price is set here on the server, never by the browser. The SUB- reference is what the
// Paystack webhook recognises as a subscription payment; it then checks the amount against
// PRO_PRICE_USD before upgrading. Renewals are charged by process-recurring-billing with the
// saved card authorisation, so no Paystack plan is used.
export async function POST() {
  if (!PAYSTACK_SECRET_KEY) {
    return NextResponse.json({ error: 'Server misconfiguration: missing Paystack keys' }, { status: 500 });
  }

  const supabase = await supabaseServer();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user || !user.email) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // Check if user is already on Pro
    const { data: subscription } = await supabase
      .from('user_subscriptions')
      .select('plan_tier')
      .eq('user_id', user.id)
      .single();

    if (subscription && subscription.plan_tier === 'pro') {
      return NextResponse.json({ error: 'You are already on the Pro plan' }, { status: 400 });
    }

    const currency = paystackChargeCurrency();
    let amountMinor: number;
    try {
      amountMinor = chargeAmountMinor(PRO_PRICE_USD, await chargeRate('USD', currency));
    } catch (e: any) {
      console.error('Checkout exchange rate error:', e?.message);
      return NextResponse.json({ error: 'Could not get the exchange rate. Please try again.' }, { status: 503 });
    }

    const callbackUrl = `${process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000'}/dashboard?subscribed=true`;

    const paystackRes = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        email: user.email,
        amount: amountMinor,
        currency,
        reference: `SUB-${user.id.slice(0, 8)}-${Date.now()}`,
        callback_url: callbackUrl,
        metadata: {
          user_id: user.id,
          custom_fields: [
            {
              display_name: "Billing Amount USD",
              variable_name: "billing_amount_usd",
              value: String(PRO_PRICE_USD)
            }
          ]
        }
      }),
    });

    const data = await paystackRes.json();

    if (!data.status) {
      console.error('Paystack Error:', data);
      return NextResponse.json({ error: data.message || 'Payment initialization failed' }, { status: 500 });
    }

    // Return the checkout URL
    return NextResponse.json({ authorization_url: data.data.authorization_url });

  } catch (error: any) {
    console.error('Checkout error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
