import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@lib/require-admin';
import { supabaseServer } from '@lib/supabase-server';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  // Admin only: these change trade and signal state.
  const { response } = await requireAdmin(req);
  if (response) return response;
  const params = await props.params;
  if (!UUID.test(params.id)) return NextResponse.json({ ok: false, error: 'invalid id' }, { status: 400 });
  const supabase = await supabaseServer();
  const client = supabase;
  const { data: reqRow, error: reqErr } = await client
    .from('profit_take_requests')
    .select('trade_id')
    .eq('id', params.id)
    .single();
  if (reqErr || !reqRow) {
    return NextResponse.json({ ok: false, error: 'request not found' }, { status: 404 });
  }
  const { error: tradeErr } = await client
    .from('trades')
    .update({
      status: 'CLOSED',
      close_reason: 'TARGET',
      closed_at: new Date().toISOString(),
    })
    .eq('id', reqRow.trade_id);
  if (tradeErr) {
    return NextResponse.json({ ok: false, error: tradeErr.message }, { status: 500 });
  }
  await client
    .from('profit_take_requests')
    .update({ status: 'APPROVED', decision_at: new Date().toISOString() })
    .eq('id', params.id);
  return NextResponse.json({ ok: true, closedTradeId: reqRow.trade_id });
}
