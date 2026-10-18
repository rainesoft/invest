import { NextRequest, NextResponse } from 'next/server';
import { insertAuditLog } from '@core/audit';
import { requireAdmin } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse, readJson } from '@lib/api';
import { describeZodError, opportunityRejectSchema, uuidSchema } from '@lib/validation';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const id = uuidSchema.safeParse(params.id);
  if (!id.success) {
    return NextResponse.json({ ok: false, error: 'Invalid opportunity id' }, { status: 400 });
  }

  const body = opportunityRejectSchema.safeParse((await readJson(req)) ?? {});
  if (!body.success) {
    return NextResponse.json({ ok: false, error: describeZodError(body.error) }, { status: 400 });
  }

  try {
    const client = supabaseAdmin();
    const { error } = await client
      .from('trade_opportunities')
      .update({ status: 'REJECTED' })
      .eq('id', id.data);
    if (error) return errorResponse('opportunities/reject', error, 'Failed to reject opportunity');

    try {
      await insertAuditLog(client, {
        actor_type: 'USER',
        actor_id: auth.user.id,
        action: 'REJECT_OPPORTUNITY',
        entity_type: 'opportunity',
        entity_id: id.data,
        payload_json: { reason: body.data.reason },
      });
    } catch (auditErr) {
      console.error('[opportunities/reject] audit log failed:', auditErr);
    }

    return NextResponse.json({ ok: true, opportunityId: id.data });
  } catch (err) {
    return errorResponse('opportunities/reject', err);
  }
}
