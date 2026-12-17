import { NextResponse } from 'next/server';
import { createClient, type User } from '@supabase/supabase-js';
import { supabaseServer } from '@lib/supabase-server';

type AdminLookup =
  | { user: User; status?: undefined; error?: undefined }
  | { user?: undefined; status: 401 | 403 | 500; error: string };

type AdminCheck =
  | { user: User; response?: undefined }
  | { user?: undefined; response: NextResponse };

async function lookupAdmin(authHeader: string | null): Promise<AdminLookup> {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const serviceClient = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    db: { schema: 'invest' },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: { user }, error: authError } = authHeader
    ? await serviceClient.auth.getUser(authHeader.replace(/^Bearer\s+/i, ''))
    : await (await supabaseServer()).auth.getUser();

  if (authError || !user) return { status: 401, error: 'Unauthorized' };

  const { data: row, error } = await serviceClient
    .from('users')
    .select('is_admin')
    .eq('id', user.id)
    .maybeSingle();

  if (error) {
    console.error('[requireAdmin] Could not check admin status:', error.message);
    return { status: 500, error: 'Could not check permissions' };
  }
  if (row?.is_admin !== true) return { status: 403, error: 'Forbidden' };

  return { user };
}

/**
 * For route handlers. Only lets RaineInvest admins through. The caller is
 * identified by a Bearer token if one is sent, otherwise by the session cookie.
 * Return `response` straight away when it is set.
 */
export async function requireAdmin(req: Request): Promise<AdminCheck> {
  const result = await lookupAdmin(req.headers.get('Authorization'));
  if (result.user) return { user: result.user };
  return { response: NextResponse.json({ ok: false, error: result.error }, { status: result.status }) };
}

/**
 * For server actions and server components, using the session cookie. The admin
 * layout does not protect these, so each one has to check for itself.
 */
export async function isAdminSession(): Promise<boolean> {
  return Boolean((await lookupAdmin(null)).user);
}
