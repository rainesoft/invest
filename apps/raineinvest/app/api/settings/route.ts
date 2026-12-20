import { NextResponse } from 'next/server';
import { supabaseServer } from '@lib/supabase-server';
import { lazyServiceClient } from '@lib/supabase-admin';
import { isAdminSession } from '@lib/require-admin';
import { z } from 'zod';
import { badRequest, issueMessage } from '@lib/validation';

// Brokers the execution code knows (packages/execution) and the signal tiers
// the agents assign. Anything else is refused rather than stored.
const BROKERS = ['ALPACA', 'METAAPI', 'MT5_VPS'] as const;
const TIERS = ['S-Tier', 'A-Tier', 'B-Tier', 'C-Tier'] as const;

// Only the fields with a fixed set of values or a type are checked here; the
// numeric limits are clamped below and other keys are ignored, as before.
const Body = z.object({
  action: z.enum(['generate_telegram_link_token', 'disconnect_telegram']).optional(),
  active_broker: z.enum(BROKERS).nullish(),
  alpaca_key: z.string().max(256).nullish(),
  alpaca_secret: z.string().max(256).nullish(),
  auto_trade_tiers: z.array(z.enum(TIERS)).max(TIERS.length).nullish(),
}).passthrough();

// telegram_chat_id and high_water_mark_equity are not writable with a user
// session (migration 12), so the two writes that touch them use the service role.
const service = lazyServiceClient({ auth: { persistSession: false } });

export async function GET(request: Request) {
  const supabase = await supabaseServer();

  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { data: settings, error } = await supabase
    .from('user_risk_settings')
    .select('*')
    .eq('user_id', user.id)
    .single();

  if (error && error.code !== 'PGRST116') {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // If no settings exist yet (PGRST116), return an empty object,
  // the frontend will fall back to its default state.
  // The broker secret is never sent back to the browser.
  const safe = settings ? { ...settings, alpaca_secret: '', has_alpaca_secret: Boolean(settings.alpaca_secret) } : {};
  return NextResponse.json({ settings: safe });
}

export async function POST(request: Request) {
  const supabase = await supabaseServer();

  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const raw = await request.json().catch(() => undefined);
    if (raw === undefined) return badRequest('Request body must be JSON');
    const parsed = Body.safeParse(raw);
    if (!parsed.success) return badRequest(issueMessage(parsed.error));
    const body: Record<string, any> = parsed.data;

    if (body.action === 'generate_telegram_link_token') {
      const token = crypto.randomUUID();
      const { error } = await supabase
        .from('user_risk_settings')
        .upsert({ user_id: user.id, telegram_link_token: token }, { onConflict: 'user_id' });
      if (error) throw error;
      return NextResponse.json({ success: true, token });
    }

    if (body.action === 'disconnect_telegram') {
      const { error } = await service
        .from('user_risk_settings')
        .update({ telegram_chat_id: null, telegram_link_token: null })
        .eq('user_id', user.id);
      if (error) throw error;
      return NextResponse.json({ success: true });
    }

    const updates: any = { user_id: user.id };
    // Clamp a numeric field, ignoring values that aren't finite numbers.
    const clamp = (key: string, min: number, max: number) => {
      if (!(key in body)) return;
      const n = Number(body[key]);
      if (Number.isFinite(n)) updates[key] = Math.min(max, Math.max(min, n));
    };
    
    // portfolio_capital is not accepted: the database sets it from the wallet balance
    clamp('risk_per_trade_pct', 0.001, 0.2);
    clamp('max_portfolio_heat_pct', 0.01, 1.0);
    clamp('max_drawdown_pct', 0.01, 1.0);
    clamp('max_spread_points', 0, 1000);
    clamp('max_volume_per_trade', 0.01, 100);
    // The high-water mark is the drawdown breaker's reference. Resetting it
    // (the "Reset Drawdown Breaker" button sends 0) re-arms trading after a
    // drawdown on the shared broker account, so only an admin may do it.
    let resetDrawdown = false;
    if ('high_water_mark_equity' in body && Number(body.high_water_mark_equity) === 0) {
      const { data: current } = await supabase
        .from('user_risk_settings')
        .select('high_water_mark_equity')
        .eq('user_id', user.id)
        .maybeSingle();
      if (current && Number(current.high_water_mark_equity) !== 0) {
        if (!(await isAdminSession())) {
          return NextResponse.json({ error: 'Only an admin can reset the drawdown breaker.' }, { status: 403 });
        }
        resetDrawdown = true;
      }
    }
    if (typeof body.active_broker === 'string') updates.active_broker = body.active_broker;
    if (typeof body.alpaca_key === 'string') updates.alpaca_key = body.alpaca_key;
    // An empty secret means "unchanged" (GET never returns the stored secret).
    if (typeof body.alpaca_secret === 'string' && body.alpaca_secret) updates.alpaca_secret = body.alpaca_secret;
    if ('is_live_execution_enabled' in body) updates.is_live_execution_enabled = Boolean(body.is_live_execution_enabled);
    if ('auto_trade_enabled' in body) updates.auto_trade_enabled = Boolean(body.auto_trade_enabled);
    if ('sync_trailing_stops' in body) updates.sync_trailing_stops = Boolean(body.sync_trailing_stops);
    if ('auto_trade_tiers' in body) updates.auto_trade_tiers = Array.isArray(body.auto_trade_tiers) ? Array.from(new Set(body.auto_trade_tiers)) : [];
    if ('use_partial_profit_taking' in body) updates.use_partial_profit_taking = Boolean(body.use_partial_profit_taking);

    const { data, error } = await supabase
      .from('user_risk_settings')
      .upsert(updates, { onConflict: 'user_id' })
      .select()
      .single();

    if (error) throw error;

    if (resetDrawdown) {
      const { error: resetError } = await service
        .from('user_risk_settings')
        .update({ high_water_mark_equity: 0 })
        .eq('user_id', user.id);
      if (resetError) throw resetError;
      if (data) data.high_water_mark_equity = 0;
    }

    return NextResponse.json({ success: true, settings: { ...data, alpaca_secret: '', has_alpaca_secret: Boolean(data?.alpaca_secret) } });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
