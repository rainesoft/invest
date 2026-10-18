import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';
import { errorResponse } from '@lib/api';
import { uuidSchema } from '@lib/validation';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const opportunityId = uuidSchema.safeParse(params.id);
  if (!opportunityId.success) {
    return NextResponse.json({ ok: false, error: 'Invalid opportunity id' }, { status: 400 });
  }

  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return errorResponse('opportunities/execute', 'missing Supabase env', 'Server misconfiguration');
  }

  try {
    // Manual executions are allocated to the PAMM master account (this used to
    // be a hard-coded "mock auth" user id).
    const { data: master, error: masterError } = await supabaseAdmin()
      .from('user_risk_settings')
      .select('user_id')
      .eq('is_master_account', true)
      .limit(1)
      .maybeSingle();

    if (masterError) return errorResponse('opportunities/execute', masterError);
    if (!master?.user_id) {
      return NextResponse.json({ ok: false, error: 'No master account configured' }, { status: 409 });
    }

    // Delegate to the agent-trade edge function (risk manager, sizing, routing).
    // agent-trade only accepts the service-role bearer for MANUAL_EXECUTION
    // requests carrying `requested_by`.
    const response = await fetch(`${supabaseUrl}/functions/v1/agent-trade`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        action: 'MANUAL_EXECUTION',
        user_id: master.user_id,
        opportunity_id: opportunityId.data,
        requested_by: auth.user.id,
      }),
      cache: 'no-store',
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return errorResponse('opportunities/execute', `agent-trade ${response.status}: ${detail}`, 'Execution failed', 502);
    }

    const result = await response.json();
    const execution = result.executions?.[0];

    if (execution && (execution.status === 'REJECTED' || execution.status === 'FAILED')) {
      console.warn('[opportunities/execute] execution not filled:', execution);
      return NextResponse.json(
        { ok: false, error: `Execution ${execution.status} by risk manager` },
        { status: 422 },
      );
    }

    return NextResponse.json({ ok: true, result });
  } catch (err) {
    return errorResponse('opportunities/execute', err, 'Execution failed');
  }
}
