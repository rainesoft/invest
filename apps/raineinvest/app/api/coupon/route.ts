import { NextRequest, NextResponse } from 'next/server';
import { supabaseServer } from '@lib/supabase-server';
import { lazyServiceClient } from '@lib/supabase-admin';
import { PRO_PRICE_USD } from '@lib/pricing';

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

    const nextBillingDate = new Date();
    nextBillingDate.setDate(nextBillingDate.getDate() + 90);
    const proTrial = {
      status: 'active',
      plan_tier: 'pro',
      billing_amount_usd: PRO_PRICE_USD, // Standard price, billed after the 90 free days
      next_billing_date: nextBillingDate.toISOString(),
      cancel_at_period_end: false,
      updated_at: new Date().toISOString(),
    };

    // Every user gets a free-tier row at signup (migration 12). Redeem only on a
    // row that has never been on a paid plan or trial (no next_billing_date).
    // The conditional update is atomic, so two concurrent requests can't both win.
    const { data: redeemed, error: updateError } = await supabaseAdmin
      .from('user_subscriptions')
      .update(proTrial)
      .eq('user_id', user.id)
      .eq('plan_tier', 'free')
      .is('next_billing_date', null)
      .select('id');
    if (updateError) {
      console.error('Coupon update error:', updateError.message);
      return NextResponse.json({ error: 'Failed to activate subscription' }, { status: 500 });
    }

    if (!redeemed || redeemed.length === 0) {
      // Either the user already had a plan or trial, or (accounts created before
      // migration 12) has no row yet: insert one, which fails if a row exists.
      const { error: insertError } = await supabaseAdmin
        .from('user_subscriptions')
        .insert({ user_id: user.id, ...proTrial });
      if (insertError) {
        const status = insertError.code === '23505' ? 409 : 500;
        if (status === 500) console.error('Coupon insert error:', insertError.message);
        return NextResponse.json(
          { error: status === 409 ? 'This account has already used a coupon or has a subscription' : 'Failed to activate subscription' },
          { status },
        );
      }
    }

    return NextResponse.json({ success: true, message: '3 months free applied!' }, { status: 200 });
  } catch (error: any) {
    console.error('Coupon route exception:', error?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
