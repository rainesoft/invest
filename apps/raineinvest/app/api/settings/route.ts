import { NextResponse } from 'next/server';
import { supabaseServer } from '@lib/supabase-server';
import { errorResponse, readJson } from '@lib/api';
import { describeZodError, settingsActionSchema, settingsUpdateSchema } from '@lib/validation';

export const dynamic = 'force-dynamic';

/**
 * Columns returned to the browser. Never include credentials
 * (alpaca_key/alpaca_secret, telegram_bot_token, meta_api_*) or link tokens.
 */
const SETTINGS_COLUMNS = [
  'portfolio_capital',
  'risk_per_trade_pct',
  'max_portfolio_heat_pct',
  'max_drawdown_pct',
  'max_daily_drawdown_pct',
  'high_water_mark_equity',
  'max_spread_points',
  'max_volume_per_trade',
  'active_broker',
  'is_live_execution_enabled',
  'auto_trade_enabled',
  'sync_trailing_stops',
  'auto_trade_tiers',
  'telegram_chat_id',
  'use_partial_profit_taking',
  'updated_at',
].join(', ');

export async function GET() {
  const supabase = supabaseServer();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { data: settings, error } = await supabase
    .from('user_risk_settings')
    .select(SETTINGS_COLUMNS)
    .eq('user_id', user.id)
    .maybeSingle();

  if (error) return errorResponse('settings GET', error, 'Failed to load settings');

  // No row yet: the frontend falls back to its defaults.
  return NextResponse.json({ settings: settings || {} });
}

export async function POST(request: Request) {
  const supabase = supabaseServer();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await readJson(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  try {
    if ('action' in body) {
      const action = settingsActionSchema.safeParse(body);
      if (!action.success) {
        return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
      }

      if (action.data.action === 'generate_telegram_link_token') {
        const token = crypto.randomUUID();
        const { error } = await supabase
          .from('user_risk_settings')
          .upsert({ user_id: user.id, telegram_link_token: token }, { onConflict: 'user_id' });
        if (error) return errorResponse('settings POST link token', error, 'Failed to generate link');
        return NextResponse.json({ success: true, token });
      }

      // disconnect_telegram
      const { error } = await supabase
        .from('user_risk_settings')
        .upsert({ user_id: user.id, telegram_chat_id: null, telegram_link_token: null }, { onConflict: 'user_id' });
      if (error) return errorResponse('settings POST disconnect', error, 'Failed to disconnect Telegram');
      return NextResponse.json({ success: true });
    }

    // Only whitelisted, validated fields reach the DB. is_admin, is_master_account,
    // telegram_chat_id etc. are stripped.
    const parsed = settingsUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: describeZodError(parsed.error) }, { status: 400 });
    }

    const updates: Record<string, unknown> = { user_id: user.id };
    for (const [key, value] of Object.entries(parsed.data)) {
      if (value !== undefined) updates[key] = value;
    }

    const { data, error } = await supabase
      .from('user_risk_settings')
      .upsert(updates, { onConflict: 'user_id' })
      .select(SETTINGS_COLUMNS)
      .single();

    if (error) return errorResponse('settings POST', error, 'Failed to save settings');

    return NextResponse.json({ success: true, settings: data });
  } catch (err) {
    return errorResponse('settings POST', err, 'Failed to save settings');
  }
}
