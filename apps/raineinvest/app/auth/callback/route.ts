import { NextResponse } from 'next/server';
import { supabaseServer } from '@lib/supabase-server';

/** Only allow same-site relative paths, so the callback can't be used as an open redirect. */
function safeNextPath(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/dashboard';
  return raw;
}

export async function GET(request: Request) {
  const requestUrl = new URL(request.url);
  const code = requestUrl.searchParams.get('code');
  const next = safeNextPath(requestUrl.searchParams.get('next'));

  if (code) {
    const supabase = await supabaseServer();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      const target = new URL(next, requestUrl.origin);
      if (target.origin === requestUrl.origin) return NextResponse.redirect(target);
    } else {
      console.error('Error exchanging code for session:', error.message);
    }
  }

  // No code, a failed exchange or an off-site target: send the user to login.
  return NextResponse.redirect(new URL('/login', requestUrl.origin));
}
