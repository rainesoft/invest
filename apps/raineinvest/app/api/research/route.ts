import { NextResponse } from 'next/server';
import { requireAdmin } from '@lib/auth';
import { errorResponse, readJson } from '@lib/api';
import { describeZodError, researchRequestSchema } from '@lib/validation';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = researchRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: describeZodError(parsed.error) }, { status: 400 });
  }

  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    return errorResponse('research', 'missing Supabase env', 'Server misconfiguration');
  }

  try {
    const params = new URLSearchParams();
    params.append('symbols', parsed.data.symbol);
    if (parsed.data.timeframe) params.append('timeframe', parsed.data.timeframe);

    const res = await fetch(`${url}/functions/v1/agent-swing?${params.toString()}`, {
      headers: { Authorization: `Bearer ${key}` },
      cache: 'no-store',
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return errorResponse('research', `agent-swing ${res.status}: ${detail}`, 'Research run failed', 502);
    }

    return new NextResponse(res.body, {
      status: res.status,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  } catch (err) {
    return errorResponse('research', err, 'Research run failed');
  }
}
