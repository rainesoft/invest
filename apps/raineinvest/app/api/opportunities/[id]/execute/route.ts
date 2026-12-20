import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@lib/require-admin';
import { invalidId } from '@lib/validation';

export const maxDuration = 60;

export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

  try {
    // 1. Only admins can place trades; the trade runs for the signed-in admin
    const { user, response: denied } = await requireAdmin(req);
    if (denied) return denied;
    const badId = invalidId(params.id, { ok: true });
    if (badId) return badId;

    // 2. Delegate execution to the Exness Executor Edge Function
    // This allows us to reuse all the complex MetaApi routing, tier validation, 
    // drawdown breakers, and position sizing logic without duplicating it here.
    const edgeFunctionUrl = `${supabaseUrl}/functions/v1/agent-trade`;
    
    const response = await fetch(edgeFunctionUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${supabaseKey}`
      },
      body: JSON.stringify({
        action: 'MANUAL_EXECUTION',
        user_id: user.id,
        opportunity_id: params.id
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('[Execution Edge Function Error]', errorText);
      throw new Error(errorText);
    }

    const result = await response.json();
    const execution = result.executions?.[0];

    if (execution && (execution.status === 'REJECTED' || execution.status === 'FAILED')) {
       throw new Error(`Execution ${execution.status} by Risk Manager: ${execution.error_message || 'Unknown reason'}`);
    }

    return NextResponse.json({ ok: true, result });
    
  } catch (error: any) {
    console.error('[Execution Error]', error.message);
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }
}
