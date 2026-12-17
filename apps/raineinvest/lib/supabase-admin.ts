import { createClient, type SupabaseClient } from '@supabase/supabase-js';

type ClientOptions = NonNullable<Parameters<typeof createClient>[2]>;

/**
 * Service-role Supabase client (invest schema) that is created on first use,
 * not when the module loads. `next build` imports every route to collect page
 * data, so a module-level client made the whole build fail whenever
 * SUPABASE_SERVICE_ROLE_KEY was missing (for example on a Vercel project
 * without env vars). Now only the request that needs the key fails.
 */
export function lazyServiceClient(options: Omit<ClientOptions, 'db'> = {}): SupabaseClient<any, any, any> {
  let client: SupabaseClient<any, any, any> | null = null;
  const get = () => {
    if (client) return client;
    const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      throw new Error('Supabase is not configured: set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
    }
    client = createClient(url, key, { ...options, db: { schema: 'invest' } });
    return client;
  };
  return new Proxy({} as SupabaseClient<any, any, any>, {
    get(_target, prop) {
      const c = get() as any;
      const value = c[prop];
      return typeof value === 'function' ? value.bind(c) : value;
    },
  });
}
