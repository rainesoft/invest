import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { requireAdmin } from '@lib/require-admin';
import { insertAuditLog } from '@core/audit';

/** Close a withdrawal: mark it as paid, or cancel it and refund the customer. */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const { user, response } = await requireAdmin(req);
  if (response) return response;

  const { action, payoutReference, reason } = await req.json().catch(() => ({}));
  if (action !== 'paid' && action !== 'cancel') {
    return NextResponse.json({ error: 'Action must be "paid" or "cancel"' }, { status: 400 });
  }

  const supabase = createClient(
    process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { db: { schema: 'invest' } }
  );

  const { data, error } = action === 'paid'
    ? await supabase.rpc('complete_withdrawal', {
        p_withdrawal_id: params.id, p_admin_id: user.id, p_payout_reference: String(payoutReference ?? ''),
      })
    : await supabase.rpc('cancel_withdrawal', {
        p_withdrawal_id: params.id, p_admin_id: user.id, p_reason: String(reason ?? ''),
      });

  if (error) {
    console.error(`Could not ${action} withdrawal ${params.id}:`, error.message);
    // P0002: no such request. P0001: the database refused it and the message says why.
    const status = error.code === 'P0002' ? 404 : error.code === 'P0001' ? 400 : 500;
    return NextResponse.json({ error: status === 500 ? 'Failed to update the withdrawal' : error.message }, { status });
  }

  // The withdrawal is already closed, so a logging problem must not look like a failure.
  try {
    await insertAuditLog(supabase, {
      actor_type: 'ADMIN',
      actor_id: user.id,
      action: action === 'paid' ? 'WITHDRAWAL_MARKED_PAID' : 'WITHDRAWAL_CANCELLED',
      entity_type: 'withdrawal_requests',
      entity_id: params.id,
      payload_json: { ...data, ...(action === 'paid' ? { payout_reference: payoutReference } : { reason }) },
    });
  } catch (err) {
    console.error('Could not write the audit log:', err);
  }

  return NextResponse.json({ success: true });
}
