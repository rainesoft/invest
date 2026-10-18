import { NextResponse } from 'next/server';
import { requireAdmin } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse } from '@lib/api';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_BATCH = 100;

type Outcome = { id: string; reference_code: string | null; ok: boolean; error?: string };

export async function POST(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const admin = supabaseAdmin();

    const { data: due, error: fetchError } = await admin
      .from('withdrawal_requests')
      .select('id, reference_code')
      .eq('status', 'SCHEDULED')
      .lte('scheduled_for', new Date().toISOString())
      .order('scheduled_for', { ascending: true })
      .limit(MAX_BATCH);

    if (fetchError) {
      return errorResponse('admin/withdrawals/process', fetchError, 'Failed to fetch due withdrawals');
    }

    if (!due || due.length === 0) {
      return NextResponse.json({
        processedCount: 0,
        failedCount: 0,
        total: 0,
        results: [],
        message: 'No withdrawals are due for processing',
      });
    }

    const results: Outcome[] = [];

    // Sequential on purpose: each RPC locks the platform escrow wallet.
    for (const w of due) {
      // process_due_withdrawal atomically claims the SCHEDULED row (so a
      // concurrent batch cannot double-process it), debits escrow, writes the
      // ledger and marks it COMPLETED. The Paystack transfer is still simulated.
      const { error } = await admin.rpc('process_due_withdrawal', {
        p_request_id: w.id,
        p_actor_id: auth.user.id,
      });

      if (error) {
        console.error(`[admin/withdrawals/process] ${w.id} failed:`, error);
        results.push({
          id: w.id,
          reference_code: w.reference_code ?? null,
          ok: false,
          error: error.code === 'P0001' ? 'Not claimable (already processed or not due)' : 'Processing failed',
        });
      } else {
        results.push({ id: w.id, reference_code: w.reference_code ?? null, ok: true });
      }
    }

    const processedCount = results.filter((r) => r.ok).length;
    const failedCount = results.length - processedCount;

    return NextResponse.json({
      processedCount,
      failedCount,
      total: results.length,
      results,
      message: `Processed ${processedCount} of ${results.length} due withdrawals.`,
    });
  } catch (err) {
    return errorResponse('admin/withdrawals/process', err);
  }
}
