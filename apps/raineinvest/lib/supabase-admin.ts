import 'server-only';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Service-role Supabase client factory.
 *
 * - Bypasses RLS: only call it AFTER the route/action has authenticated the
 *   caller and checked ownership/admin rights itself.
 * - Created lazily (never at module scope) so `next build` does not need the
 *   service-role env vars and so the key is read at request time.
 * - Server-only: `server-only` makes any client-bundle import a build error,
 *   and the runtime check below is a second line of defence.
 */
export function supabaseAdmin(): SupabaseClient {
  if (typeof window !== 'undefined') {
    throw new Error('supabaseAdmin() must never be called in the browser');
  }

  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceRoleKey) {
    throw new Error('Supabase service-role client is not configured');
  }

  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      // Never let Next's fetch cache serve privileged data across requests.
      fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }),
    },
  });
}
