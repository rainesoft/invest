import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { TERMS_VERSION } from '@lib/terms';

// Pages that need a signed-in user (the (vault) group, admin and onboarding).
const PROTECTED_PREFIXES = [
  '/dashboard', '/wallet', '/settings', '/audit-log', '/fund-history', '/help', '/profit-takes',
  '/admin', '/onboarding',
];

export async function middleware(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const supabase = createServerClient(
    process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { db: { schema: 'invest' },
      cookieOptions: {
        name: 'sb-ai-trading-auth'
      },
      cookies: {
        get(name: string) {
          return request.cookies.get(name)?.value;
        },
        set(name: string, value: string, options: CookieOptions) {
          request.cookies.set({
            name,
            value,
            ...options,
          });
          supabaseResponse = NextResponse.next({
            request: {
              headers: request.headers,
            },
          });
          supabaseResponse.cookies.set({
            name,
            value,
            ...options,
          });
        },
        remove(name: string, options: CookieOptions) {
          request.cookies.set({
            name,
            value: '',
            ...options,
          });
          supabaseResponse = NextResponse.next({
            request: {
              headers: request.headers,
            },
          });
          supabaseResponse.cookies.set({
            name,
            value: '',
            ...options,
          });
        },
      },
    }
  );

  const { data, error } = await supabase.auth.getUser();

  // If there's an invalid JWT (like a deleted user), forcefully clear the cookie
  if (error && error.message.includes('User from sub claim in JWT does not exist')) {
    request.cookies.getAll().forEach(cookie => {
      if (cookie.name.startsWith('sb-')) {
        // Nuke all supabase cookies
        request.cookies.delete(cookie.name);
        supabaseResponse.cookies.set(cookie.name, '', { maxAge: 0, path: '/' });
      }
    });
    // Also try signing out to clear any client state
    await supabase.auth.signOut();
  }

  const path = request.nextUrl.pathname;
  const isProtectedRoute = PROTECTED_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix + '/'));

  if (isProtectedRoute && !data.user) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    return NextResponse.redirect(url);
  }

  // Signed-in users must have accepted the current terms (stored in auth user metadata at
  // signup, or on /terms/accept). Accounts from before the terms, accounts that joined from
  // another Rainesoft app, and everyone after a terms change are asked once.
  if (isProtectedRoute && data.user && data.user.user_metadata?.terms_version !== TERMS_VERSION) {
    const url = request.nextUrl.clone();
    url.pathname = '/terms/accept';
    url.search = `?next=${encodeURIComponent(path)}`;
    return NextResponse.redirect(url);
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * Feel free to modify this pattern to include more paths.
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
