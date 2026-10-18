import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { requireUser } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse, readJson } from '@lib/api';
import { depositRequestSchema, describeZodError, toMinorUnits } from '@lib/validation';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const user = auth.user;

  const parsed = depositRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) {
    return NextResponse.json({ error: describeZodError(parsed.error) }, { status: 400 });
  }
  const { amount, currency } = parsed.data;

  const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
  if (!paystackSecret) {
    return errorResponse('wallet/deposit', 'PAYSTACK_SECRET_KEY missing', 'Payments are not configured');
  }

  try {
    const supabase = supabaseAdmin();
    const reference = `DEP-${crypto.randomUUID()}`;

    // 1. Resolve the caller's own wallet for this currency.
    const { data: wallet, error: walletError } = await supabase
      .from('wallets')
      .select('id')
      .eq('user_id', user.id)
      .eq('currency', currency)
      .eq('is_platform', false)
      .maybeSingle();

    if (walletError) return errorResponse('wallet/deposit', walletError);
    if (!wallet) {
      return NextResponse.json({ error: 'Wallet not found for specified currency' }, { status: 400 });
    }

    // 2. Record the intent as PENDING_PAYMENT.
    const { error: insertError } = await supabase.from('deposit_requests').insert({
      user_id: user.id,
      wallet_id: wallet.id,
      amount,
      currency,
      reference_code: reference,
      status: 'PENDING_PAYMENT',
      payment_gateway: 'paystack',
    });

    if (insertError) return errorResponse('wallet/deposit', insertError, 'Failed to initiate deposit');

    // 3. Initialise the Paystack checkout with the server-validated amount.
    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${paystackSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: user.email,
        amount: toMinorUnits(amount),
        currency,
        reference,
        metadata: {
          custom_fields: [{ display_name: 'User ID', variable_name: 'user_id', value: user.id }],
        },
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });

    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.status || !data?.data?.authorization_url) {
      return errorResponse('wallet/deposit', data ?? `Paystack HTTP ${response.status}`, 'Payment provider could not start the deposit', 502);
    }

    return NextResponse.json({
      authorization_url: data.data.authorization_url,
      reference,
    });
  } catch (err) {
    return errorResponse('wallet/deposit', err);
  }
}
