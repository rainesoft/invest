import { NextRequest, NextResponse } from 'next/server';
import { supabaseServer } from '@lib/supabase-server';
import { lazyServiceClient } from '@lib/supabase-admin';

const supabaseAdmin = lazyServiceClient();

/**
 * Redeems the promo coupon: 3 months of Pro free, once per account.
 * The code lives in the PROMO_COUPON_CODE env var (never in this public repo);
 * when it is unset, coupons are switched off.
 */
export async function POST(req: NextRequest) {
  try {
    const supabase = await supabaseServer();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const promo = (process.env.PROMO_COUPON_CODE || '').trim().toUpperCase();
    const body = await req.json().catch(() => ({}));
    const couponCode = typeof body?.couponCode === 'string' ? body.couponCode.trim().toUpperCase() : '';
    if (!promo || !couponCode || couponCode !== promo) {
      return NextResponse.json({ error: 'Invalid coupon code' }, { status: 400 });
    }

    // One redemption per account: any existing subscription row means the user
    // already subscribed or already used the coupon.
    const { data: existing, error: existingError } = await supabaseAdmin
      .from('user_subscriptions')
      .select('id')
      .eq('user_id', user.id)
      .maybeSingle();
    if (existingError) {
      console.error('Coupon lookup error:', existingError.message);
      return NextResponse.json({ error: 'Could not check your subscription' }, { status: 500 });
    }
    if (existing) {
      return NextResponse.json({ error: 'This account has already used a coupon or has a subscription' }, { status: 409 });
    }

    const nextBillingDate = new Date();
    nextBillingDate.setDate(nextBillingDate.getDate() + 90);

    const { error: insertError } = await supabaseAdmin
      .from('user_subscriptions')
      .insert({
        user_id: user.id,
        status: 'active',
        plan_tier: 'pro',
        billing_amount_usd: 100, // Standard fee, billed after the 90 free days
        next_billing_date: nextBillingDate.toISOString(),
        cancel_at_period_end: false,
      });

    if (insertError) {
      // A unique violation means a concurrent request already redeemed it.
      const status = insertError.code === '23505' ? 409 : 500;
      console.error('Coupon insert error:', insertError.message);
      return NextResponse.json({ error: status === 409 ? 'Coupon already used' : 'Failed to activate subscription' }, { status });
    }

    return NextResponse.json({ success: true, message: '3 months free applied!' }, { status: 200 });
  } catch (error: any) {
    console.error('Coupon route exception:', error?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
