import { NextRequest, NextResponse } from 'next/server';
import { supabaseServer } from '@lib/supabase-server';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse, readJson } from '@lib/api';
import { couponRequestSchema } from '@lib/validation';

export const dynamic = 'force-dynamic';

const COUPON_ERRORS: Array<[prefix: string, message: string]> = [
  ['INVALID_COUPON', 'Invalid coupon code'],
  ['COUPON_EXHAUSTED', 'This coupon is no longer available'],
  ['ALREADY_REDEEMED', 'You have already redeemed this coupon'],
];

export async function POST(req: NextRequest) {
  try {
    // 1. Authenticate (cookie session).
    const { data: { user }, error: authError } = await supabaseServer().auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 2. Validate input shape only; the DB decides whether the code is valid.
    const parsed = couponRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid coupon code' }, { status: 400 });
    }

    // 3. redeem_coupon validates against `coupons`, enforces one redemption
    //    per user per code and extends/activates the subscription atomically.
    const { data, error } = await supabaseAdmin().rpc('redeem_coupon', {
      p_code: parsed.data.couponCode,
      p_user_id: user.id,
    });

    if (error) {
      const msg = (error.message || '').trim();
      const known = COUPON_ERRORS.find(([prefix]) => msg.startsWith(prefix));
      if (known) {
        return NextResponse.json({ error: known[1] }, { status: 400 });
      }
      return errorResponse('coupon', error, 'Failed to apply coupon');
    }

    const result = (data ?? {}) as { free_days?: number; next_billing_date?: string };
    return NextResponse.json(
      {
        success: true,
        free_days: result.free_days ?? null,
        next_billing_date: result.next_billing_date ?? null,
        message: result.free_days ? `${result.free_days} free days applied!` : 'Coupon applied!',
      },
      { status: 200 },
    );
  } catch (err) {
    return errorResponse('coupon', err);
  }
}
