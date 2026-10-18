import { NextResponse } from 'next/server';
import { requireAdmin } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse, readJson } from '@lib/api';
import { depositApprovalSchema, describeZodError } from '@lib/validation';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = depositApprovalSchema.safeParse(await readJson(req));
  if (!parsed.success) {
    return NextResponse.json({ error: describeZodError(parsed.error) }, { status: 400 });
  }

  try {
    // clear_deposit atomically moves PENDING_CLEARANCE -> CLEARED and credits
    // the wallet + ledger. It raises if the row is missing or not clearable.
    const { data, error } = await supabaseAdmin().rpc('clear_deposit', {
      p_request_id: parsed.data.requestId,
      p_actor_id: auth.user.id,
    });

    if (error) {
      // P0001 = RAISE EXCEPTION from the function (not found / wrong status).
      if (error.code === 'P0001') {
        console.warn('[admin/deposits/approve] clear_deposit refused:', error.message);
        return NextResponse.json(
          { error: 'Deposit not found or not pending clearance' },
          { status: 409 },
        );
      }
      return errorResponse('admin/deposits/approve', error, 'Failed to clear deposit');
    }

    return NextResponse.json({ success: true, deposit: data });
  } catch (err) {
    return errorResponse('admin/deposits/approve', err);
  }
}
