import { NextResponse } from 'next/server';
import { createClient, type User } from '@supabase/supabase-js';
import { supabaseServer } from '@lib/supabase-server';

type AdminCheck =
  | { user: User; response?: undefined }
  | { user?: undefined; response: NextResponse };

/**
 * Only lets RaineInvest admins through. The caller is identified by a Bearer
 * token if one is sent, otherwise by the session cookie. Return `response`
 * straight away when it is set.
 */
export async function requireAdmin(req: Request): Promise<AdminCheck> {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const serviceClient = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    db: { schema: 'invest' },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const authHeader = req.headers.get('Authorization');
  const { data: { user }, error: authError } = authHeader
    ? await serviceClient.auth.getUser(authHeader.replace(/^Bearer\s+/i, ''))
    : await supabaseServer().auth.getUser();

  if (authError || !user) {
    return { response: NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 }) };
  }

  const { data: row, error } = await serviceClient
    .from('users')
    .select('is_admin')
    .eq('id', user.id)
    .maybeSingle();

  if (error) {
    console.error('[requireAdmin] Could not check admin status:', error.message);
    return { response: NextResponse.json({ ok: false, error: 'Could not check permissions' }, { status: 500 }) };
  }
  if (row?.is_admin !== true) {
    return { response: NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 }) };
  }

  return { user };
}
