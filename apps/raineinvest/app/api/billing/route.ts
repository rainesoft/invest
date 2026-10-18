import { NextRequest, NextResponse } from 'next/server';
import { supabaseServer } from '@lib/supabase-server';
import { errorResponse, readJson } from '@lib/api';
import { billingUpdateSchema } from '@lib/validation';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const supabase = supabaseServer();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: subscription, error } = await supabase
      .from('user_subscriptions')
      .select('status, plan_tier, billing_amount_usd, next_billing_date, cancel_at_period_end')
      .eq('user_id', user.id)
      .eq('status', 'active')
      .maybeSingle();

    if (error) return errorResponse('billing GET', error, 'Failed to load subscription');

    return NextResponse.json({ subscription: subscription || null }, { status: 200 });
  } catch (err) {
    return errorResponse('billing GET', err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const supabase = supabaseServer();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const parsed = billingUpdateSchema.safeParse(await readJson(req));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
    }

    const { error } = await supabase
      .from('user_subscriptions')
      .update({ cancel_at_period_end: parsed.data.cancel })
      .eq('user_id', user.id)
      .eq('status', 'active');

    if (error) return errorResponse('billing POST', error, 'Failed to update subscription');

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (err) {
    return errorResponse('billing POST', err);
  }
}
