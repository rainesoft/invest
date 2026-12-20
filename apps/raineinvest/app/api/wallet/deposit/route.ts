import { NextResponse } from 'next/server';
import { lazyServiceClient } from '@lib/supabase-admin';
import crypto from 'crypto';
import { chargeAmountMinor, chargeRate, paystackChargeCurrency } from '@lib/fx';
import { z } from 'zod';
import { badRequest, issueMessage } from '@lib/validation';

// A number, or a numeric string as before. The amount limits are checked below.
const Body = z.object({
  amount: z.union([z.number(), z.string().trim().min(1)]).nullish(),
  currency: z.string().regex(/^[A-Za-z]{3}$/, 'Currency must be a 3-letter code').nullish(),
});

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY!;
const supabase = lazyServiceClient();

/** DEPOSIT_MAX_USD, or 100000 when it is unset or not a positive number. */
function depositMax(): number {
  const n = Number(process.env.DEPOSIT_MAX_USD ?? '');
  return Number.isFinite(n) && n > 0 ? n : 100_000;
}

export async function POST(req: Request) {
  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return NextResponse.json({ error: 'Missing Authorization header' }, { status: 401 });
    }

    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const raw = await req.json().catch(() => undefined);
    if (raw === undefined) return badRequest('Request body must be JSON');
    const parsed = Body.safeParse(raw);
    if (!parsed.success) return badRequest(issueMessage(parsed.error));
    const body = parsed.data;
    const currency = typeof body.currency === 'string' ? body.currency.toUpperCase() : '';
    // Wallet amount, rounded to cents.
    const amount = Math.round(Number(body.amount) * 100) / 100;
    const minDeposit = Number(process.env.DEPOSIT_MIN_USD ?? '1');
    const maxDeposit = depositMax();
    if (!currency || !Number.isFinite(amount) || amount < minDeposit) {
      return NextResponse.json(
        { error: `Enter an amount of at least ${minDeposit} ${currency || 'USD'}` },
        { status: 400 },
      );
    }
    if (amount > maxDeposit) {
      return NextResponse.json(
        { error: `The largest deposit is ${maxDeposit} ${currency}` },
        { status: 400 },
      );
    }

    // Generate unique reference code for ledger constraints
    const reference = `DEP-${crypto.randomUUID()}`;

    // 1. Get the target wallet
    const { data: wallet, error: walletError } = await supabase
      .from('wallets')
      .select('id')
      .eq('user_id', user.id)
      .eq('currency', currency)
      .single();

    if (walletError || !wallet) {
      return NextResponse.json({ error: 'Wallet not found for specified currency' }, { status: 400 });
    }

    // 2. Work out the charge. Paystack charges in cedis; the wallet is
    // credited `amount` in its own currency. No rate, no deposit.
    const chargeCurrency = paystackChargeCurrency();
    let fxRate: number;
    try {
      fxRate = await chargeRate(currency, chargeCurrency);
    } catch (fxError) {
      console.error('Exchange rate unavailable:', fxError);
      return NextResponse.json(
        { error: 'We could not get today\'s exchange rate. Please try again in a few minutes.' },
        { status: 503 },
      );
    }
    const chargeMinor = chargeAmountMinor(amount, fxRate);

    // 3. Insert into deposit_requests table as PENDING_PAYMENT
    const { error: insertError } = await supabase
      .from('deposit_requests')
      .insert({
        user_id: user.id,
        wallet_id: wallet.id,
        amount: amount,
        currency: currency,
        charge_currency: chargeCurrency,
        charge_amount_minor: chargeMinor,
        fx_rate: fxRate,
        reference_code: reference,
        status: 'PENDING_PAYMENT',
        payment_gateway: 'paystack'
      });

    if (insertError) {
      console.error('Failed to create deposit request:', insertError);
      return NextResponse.json({ error: 'Failed to initiate deposit' }, { status: 500 });
    }

    // Initialize Paystack Checkout
    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      signal: AbortSignal.timeout(10_000),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        email: user.email,
        amount: chargeMinor, // smallest unit of the charge currency (pesewas)
        currency: chargeCurrency,
        reference: reference,
        metadata: {
          custom_fields: [
            {
              display_name: "User ID",
              variable_name: "user_id",
              value: user.id
            },
            {
              display_name: `Wallet credit (${currency})`,
              variable_name: "wallet_credit",
              value: amount.toFixed(2)
            },
            {
              display_name: "Exchange rate",
              variable_name: "fx_rate",
              value: String(fxRate)
            }
          ]
        }
      })
    });

    const data = await response.json();
    
    if (!data.status) {
      return NextResponse.json({ error: data.message }, { status: 400 });
    }

    return NextResponse.json({
      authorization_url: data.data.authorization_url,
      reference: reference,
      charge_currency: chargeCurrency,
      charge_amount: chargeMinor / 100,
      fx_rate: fxRate
    });
    
  } catch (error: any) {
    console.error('Deposit Init Error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
