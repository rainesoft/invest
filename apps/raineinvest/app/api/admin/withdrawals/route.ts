import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireAdmin } from '@lib/require-admin';

export const dynamic = 'force-dynamic';

/** Withdrawals waiting to be paid, the earliest due first. */
export async function GET(req: Request) {
  const { response } = await requireAdmin(req);
  if (response) return response;

  const supabase = createClient(
    process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { db: { schema: 'invest' }, global: { fetch: (url, options) => fetch(url, { ...options, cache: 'no-store', signal: options?.signal ?? AbortSignal.timeout(10_000) }) } }
  );

  const { data: requests, error } = await supabase
    .from('withdrawal_requests')
    .select('id, user_id, amount, performance_fee, currency, reference_code, destination_details, scheduled_for, created_at')
    .in('status', ['SCHEDULED', 'PENDING'])
    .order('scheduled_for', { ascending: true });

  if (error) {
    console.error('Failed to fetch withdrawals:', error.message);
    return NextResponse.json({ error: 'Failed to fetch withdrawals' }, { status: 500 });
  }

  const userIds = [...new Set(requests.map(r => r.user_id))];
  const { data: users } = userIds.length
    ? await supabase.from('users').select('id, email').in('id', userIds)
    : { data: [] };
  const emails = new Map((users ?? []).map(u => [u.id, u.email]));

  return NextResponse.json({
    withdrawals: requests.map(r => ({ ...r, user_email: emails.get(r.user_id) || r.user_id })),
  });
}
