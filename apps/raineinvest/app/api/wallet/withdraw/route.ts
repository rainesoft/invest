import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { requireUser } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse, readJson } from '@lib/api';
import { describeZodError, withdrawalRequestSchema } from '@lib/validation';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const user = auth.user;

  const parsed = withdrawalRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) {
    return NextResponse.json({ error: describeZodError(parsed.error) }, { status: 400 });
  }
  const { amount, currency, walletId, destination } = parsed.data;

  try {
    const supabase = supabaseAdmin();
    const reference = `WDL-${crypto.randomUUID()}`;

    // Ownership check up front (request_withdrawal also enforces it).
    const { data: wallet, error: walletError } = await supabase
      .from('wallets')
      .select('id, currency')
      .eq('id', walletId)
      .eq('user_id', user.id)
      .eq('is_platform', false)
      .maybeSingle();

    if (walletError) return errorResponse('wallet/withdraw', walletError);
    if (!wallet || wallet.currency !== currency) {
      return NextResponse.json({ error: 'Wallet not found' }, { status: 404 });
    }

    // Locks the wallet and moves funds to escrow atomically (service_role only).
    const { data: withdrawalId, error: rpcError } = await supabase.rpc('request_withdrawal', {
      p_user_id: user.id,
      p_wallet_id: walletId,
      p_amount: amount,
      p_currency: currency,
      p_reference: reference,
      p_destination: destination,
    });

    if (rpcError) {
      if (rpcError.code === 'P0001') {
        console.warn('[wallet/withdraw] request_withdrawal refused:', rpcError.message);
        return NextResponse.json(
          { error: 'Withdrawal could not be scheduled (insufficient unlocked funds or invalid wallet)' },
          { status: 400 },
        );
      }
      return errorResponse('wallet/withdraw', rpcError, 'Failed to request withdrawal');
    }

    const { data: requestRecord } = await supabase
      .from('withdrawal_requests')
      .select('scheduled_for')
      .eq('id', withdrawalId)
      .eq('user_id', user.id)
      .maybeSingle();

    return NextResponse.json({
      status: 'SCHEDULED',
      reference,
      scheduled_for: requestRecord?.scheduled_for ?? null,
      message: 'Withdrawal request queued successfully',
    });
  } catch (err) {
    return errorResponse('wallet/withdraw', err);
  }
}
