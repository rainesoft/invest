import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseServer } from '@lib/supabase-server';
import { parseJsonBody } from '@lib/validation';

const Body = z.object({ auto_trading_enabled: z.boolean() });

export async function GET(request: Request) {
  try {
    const supabase = await supabaseServer();
    
    // Auth Check
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { data: userData } = await supabase.from('users').select('is_admin').eq('id', user.id).single();
    if (!userData?.is_admin) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

    const { data } = await supabase
      .from('system_settings')
      .select('value')
      .eq('key', 'auto_trading_enabled')
      .single();

    const isEnabled = data ? (data.value === true || data.value === 'true') : true;

    return NextResponse.json({ auto_trading_enabled: isEnabled });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const supabase = await supabaseServer();
    
    // Auth Check
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { data: userData } = await supabase.from('users').select('is_admin').eq('id', user.id).single();
    if (!userData?.is_admin) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

    const parsed = await parseJsonBody(request, Body);
    if (parsed.response) return parsed.response;
    const isEnabled = parsed.data.auto_trading_enabled;

    const { error } = await supabase
      .from('system_settings')
      .upsert({ key: 'auto_trading_enabled', value: isEnabled }, { onConflict: 'key' });

    if (error) throw error;

    return NextResponse.json({ success: true, auto_trading_enabled: isEnabled });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
