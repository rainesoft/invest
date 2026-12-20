import { createClient } from '@supabase/supabase-js';
import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@lib/require-admin';
import { insertAuditLog } from '@core/audit';
import { z } from 'zod';
import { invalidId, parseJsonBody } from '@lib/validation';

const Body = z.object({ reason: z.string().max(1000).nullish() });

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  // Rejecting a signal also closes its open trades, so only admins may do it
  const { user, response } = await requireAdmin(req);
  if (response) return response;

  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const client = createClient(supabaseUrl, supabaseKey, { db: { schema: 'invest' } });
  const badId = invalidId(params.id, { ok: true });
  if (badId) return badId;
  const parsed = await parseJsonBody(req, Body, { ok: true, emptyAs: {} });
  if (parsed.response) return parsed.response;
  const reason = parsed.data.reason ?? undefined;

  const { error } = await client
    .from('trade_opportunities')
    .update({ status: 'REJECTED' })
    .eq('id', params.id);
  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  await insertAuditLog(client, {
    actor_type: 'USER',
    actor_id: user.id,
    action: 'REJECT_OPPORTUNITY',
    entity_type: 'opportunity',
    entity_id: params.id,
    payload_json: { reason },
  });

  return NextResponse.json({ ok: true, opportunityId: params.id });
}
