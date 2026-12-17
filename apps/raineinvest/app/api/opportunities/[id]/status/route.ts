import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@lib/require-admin';
import { supabaseServer } from '@lib/supabase-server';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID = ['PENDING_APPROVAL','APPROVED','REJECTED','EXPIRED'];

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  // Admin only: these change trade and signal state.
  const { response } = await requireAdmin(req);
  if (response) return response;
  const params = await props.params;
  if (!UUID.test(params.id)) return NextResponse.json({ ok: false, error: 'invalid id' }, { status: 400 });
  const supabase = await supabaseServer();
  const body = await req.json().catch(() => ({}));
  const status: string | undefined = body.status;
  if (!status || !VALID.includes(status)) {
    return NextResponse.json({ ok: false, error: 'invalid status' }, { status: 400 });
  }

  const { data, error } = await supabase
    .from('trade_opportunities')
    .update({ status })
    .eq('id', params.id)
    .select('id');
  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }
  if (!data || data.length === 0) {
    return NextResponse.json({ ok: false, error: 'signal not found or not permitted' }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
