import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin } from '@lib/require-admin';
import { parseJsonBody } from '@lib/validation';

// One symbol or a comma-separated list, e.g. "XAUUSD" or "XAUUSD,BTCUSD".
const Body = z.object({
  symbol: z.string().regex(/^[A-Za-z0-9._]{2,20}(,[A-Za-z0-9._]{2,20}){0,19}$/, 'Symbol is required'),
  timeframe: z.string().regex(/^[A-Za-z0-9]{1,6}$/, 'Invalid timeframe').nullish(),
});

export async function POST(req: Request) {
  // Every call runs the AI agents, which costs money
  const { response } = await requireAdmin(req);
  if (response) return response;

  try {
    const parsed = await parseJsonBody(req, Body, { ok: true });
    if (parsed.response) return parsed.response;
    const { symbol, timeframe } = parsed.data;

    const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    
    if (!url || !key) {
      return NextResponse.json({ ok: false, error: 'Missing env variables' }, { status: 500 });
    }

    const fnUrl = `${url}/functions/v1`;
    
    const params = new URLSearchParams();
    params.append('symbols', symbol);
    if (timeframe) {
      params.append('timeframe', timeframe);
    }

    const res = await fetch(`${fnUrl}/agent-swing?${params.toString()}`, {
      headers: { Authorization: `Bearer ${key}` },
    });

    return new NextResponse(res.body, {
      status: res.status,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e.message }, { status: 500 });
  }
}
