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
  const { error } = await client
    .from('profit_take_requests')
    .update({ status: 'DENIED', decision_at: new Date().toISOString() })
    .eq('id', params.id);
  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
