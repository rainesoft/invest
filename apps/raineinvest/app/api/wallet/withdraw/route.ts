import { NextResponse } from 'next/server';
import { lazyServiceClient } from '@lib/supabase-admin';
import crypto from 'crypto';
import { z } from 'zod';
import { badRequest, issueMessage, uuidSchema } from '@lib/validation';

// Far above any real balance; the database checks the actual funds.
const WITHDRAWAL_MAX = 1_000_000_000;

const Body = z.object({
  amount: z.union([z.number(), z.string().trim()]).nullish(),
  currency: z.string().regex(/^[A-Za-z]{3}$/, 'Currency must be a 3-letter code').nullish(),
  walletId: z.union([uuidSchema, z.literal('')]).nullish(),
  destination: z.record(z.unknown()).nullish(),
});

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY!;
const supabase = lazyServiceClient();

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
    const { amount: rawAmount, currency, walletId, destination: rawDestination } = parsed.data;
    if (!rawAmount || !currency || !walletId || !rawDestination) {
      return NextResponse.json({ error: 'Amount, currency, walletId, and destination are required' }, { status: 400 });
    }

    const amount = Math.round(Number(rawAmount) * 100) / 100;
    if (!Number.isFinite(amount) || amount < 1) {
      return NextResponse.json({ error: 'The smallest withdrawal is 1.00' }, { status: 400 });
    }
    if (amount > WITHDRAWAL_MAX) {
      return NextResponse.json({ error: 'That amount is too large' }, { status: 400 });
    }

    // An admin pays by hand, so these have to be details a person can send money to.
    const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 100) : '');
    const destination = {
      method: rawDestination.method === 'mobile_money' ? 'mobile_money' : 'bank',
      provider: text(rawDestination.provider),
      account_name: text(rawDestination.account_name),
      account_number: text(rawDestination.account_number),
    };
    if (!destination.provider || !destination.account_name || !destination.account_number) {
      return NextResponse.json({ error: 'Bank or network, account name and account number are required' }, { status: 400 });
    }

    const reference = `WDL-${crypto.randomUUID()}`;

    // 1. Lock the funds in Escrow via the secure RPC
    const { data: withdrawalId, error: rpcError } = await supabase.rpc('request_withdrawal', {
      p_user_id: user.id,
      p_wallet_id: walletId,
      p_amount: amount,
      p_currency: currency,
      p_reference: reference,
      p_destination: destination
    });

    if (rpcError) {
      console.error('Withdrawal RPC Error:', rpcError);
      return NextResponse.json({ error: rpcError.message || 'Insufficient funds or invalid wallet' }, { status: 400 });
    }

    // 2. Fetch the scheduled processing date
    const { data: requestRecord } = await supabase
      .from('withdrawal_requests')
      .select('scheduled_for')
      .eq('id', withdrawalId)
      .single();

    // An admin pays it by hand, normally on the 1st or 15th.
    return NextResponse.json({ 
      status: 'SCHEDULED',
      reference: reference,
      scheduled_for: requestRecord?.scheduled_for,
      message: 'Withdrawal request queued successfully'
    });
    
  } catch (error: any) {
    console.error('Withdrawal Init Error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
