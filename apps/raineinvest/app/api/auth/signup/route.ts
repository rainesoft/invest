import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { TERMS_VERSION } from '@lib/terms';

// RaineInvest signup. The bot check (Cloudflare Turnstile) is verified here, on the server,
// before the account is created. It is done in the app rather than with Supabase's built-in
// CAPTCHA because that setting covers the whole shared Rainesoft project: it would also
// demand a CAPTCHA on every Institute signup and login.
//
// While TURNSTILE_SECRET_KEY is unset the check is skipped (and logged), so signups keep
// working until the keys are added.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function verifyTurnstile(token: string, ip: string | null): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    console.warn('TURNSTILE_SECRET_KEY is not set: signup bot check skipped.');
    return true;
  }
  if (!token) return false;
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json();
    return data?.success === true;
  } catch (e: any) {
    console.error('Turnstile verification failed:', e?.message);
    return false;
  }
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  const token = typeof body?.turnstileToken === 'string' ? body.turnstileToken : '';

  if (!EMAIL_RE.test(email) || email.length > 254) {
    return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 });
  }
  if (password.length < 8 || password.length > 128) {
    return NextResponse.json({ error: 'Use a password of 8 to 128 characters.' }, { status: 400 });
  }
  if (body?.acceptedTerms !== true) {
    return NextResponse.json({ error: 'Please accept the Terms of Service and Risk Disclosure to create an account.' }, { status: 400 });
  }

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null;
  if (!(await verifyTurnstile(token, ip))) {
    return NextResponse.json({ error: 'The bot check failed. Please try again.' }, { status: 400 });
  }

  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  // Same origin the browser is on (Supabase only accepts allow-listed redirect URLs).
  const origin = req.headers.get('origin') || new URL(req.url).origin;
  const { error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: `${origin}/auth/callback?next=/dashboard`,
      // Tags the signup so the database creates a RaineInvest account (invest.users) for it, and
      // keeps the accepted terms version and time with the account as a record of consent.
      data: { app: 'raineinvest', terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() },
    },
  });
  if (error) {
    return NextResponse.json({ error: error.message }, { status: error.status && error.status < 500 ? error.status : 400 });
  }
  return NextResponse.json({ ok: true });
}
