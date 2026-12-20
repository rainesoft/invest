import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@lib/require-admin';
import { parseJsonBody, uuidSchema } from '@lib/validation';

const Body = z.object({ requestId: uuidSchema });

const NEXT_PUBLIC_SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;

export async function POST(req: Request) {
  try {
    const { response } = await requireAdmin(req);
    if (response) return response;

    const parsed = await parseJsonBody(req, Body);
    if (parsed.response) return parsed.response;
    const { requestId } = parsed.data;

    const adminSecret = process.env.ADMIN_SECRET_KEY;
    if (!adminSecret) {
      console.error('ADMIN_SECRET_KEY is not set');
      return NextResponse.json({ error: 'Server is not configured to approve deposits' }, { status: 500 });
    }
    
    const edgeFunctionUrl = `${NEXT_PUBLIC_SUPABASE_URL}/functions/v1/agent-treasury`;
    
    const res = await fetch(edgeFunctionUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': adminSecret
      },
      body: JSON.stringify({ action: 'CLEAR_DEPOSIT', deposit_id: requestId })
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      console.error('Failed to clear deposit via Edge Function:', data);
      return NextResponse.json({ error: data.error || 'Failed to clear deposit' }, { status: res.status });
    }

    return NextResponse.json({ success: true });
    
  } catch (error: any) {
    console.error('Admin Deposit Approve Error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
