import { NextResponse } from 'next/server';
import { requireAdmin } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse, readJson } from '@lib/api';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const { data, error } = await supabaseAdmin()
      .from('system_settings')
      .select('value')
      .eq('key', 'auto_trading_enabled')
      .maybeSingle();

    if (error) return errorResponse('admin/settings GET', error);

    const isEnabled = data ? data.value === true || data.value === 'true' : true;
    return NextResponse.json({ auto_trading_enabled: isEnabled });
  } catch (err) {
    return errorResponse('admin/settings GET', err);
  }
}

export async function POST(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const body = (await readJson(req)) as { auto_trading_enabled?: unknown } | undefined;
  if (!body || typeof body.auto_trading_enabled !== 'boolean') {
    return NextResponse.json({ error: 'auto_trading_enabled must be a boolean' }, { status: 400 });
  }
  const isEnabled = body.auto_trading_enabled;

  try {
    const { error } = await supabaseAdmin()
      .from('system_settings')
      .upsert({ key: 'auto_trading_enabled', value: isEnabled }, { onConflict: 'key' });

    if (error) return errorResponse('admin/settings POST', error, 'Failed to update setting');

    return NextResponse.json({ success: true, auto_trading_enabled: isEnabled });
  } catch (err) {
    return errorResponse('admin/settings POST', err);
  }
}
