import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse, readJson } from '@lib/api';
import { opportunityStatusSchema, uuidSchema } from '@lib/validation';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const id = uuidSchema.safeParse(params.id);
  if (!id.success) {
    return NextResponse.json({ ok: false, error: 'Invalid opportunity id' }, { status: 400 });
  }

  const body = opportunityStatusSchema.safeParse(await readJson(req));
  if (!body.success) {
    return NextResponse.json({ ok: false, error: 'invalid status' }, { status: 400 });
  }

  try {
    const { error } = await supabaseAdmin()
      .from('trade_opportunities')
      .update({ status: body.data.status })
      .eq('id', id.data);
    if (error) return errorResponse('opportunities/status', error, 'Failed to update status');
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse('opportunities/status', err);
  }
}
