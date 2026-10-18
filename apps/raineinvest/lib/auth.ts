import 'server-only';
import { NextResponse } from 'next/server';
import type { User } from '@supabase/supabase-js';
import { supabaseServer } from './supabase-server';
import { supabaseAdmin } from './supabase-admin';

function bearerToken(req?: Request): string | null {
  const header = req?.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Resolves the calling user, verified against Supabase Auth (getUser, never
 * getSession). If the request carries an `Authorization: Bearer <jwt>` header
 * that token is verified; otherwise the session cookie is used.
 */
export async function getRequestUser(req?: Request): Promise<User | null> {
  try {
    const token = bearerToken(req);
    if (token) {
      const { data, error } = await supabaseAdmin().auth.getUser(token);
      return error ? null : data.user ?? null;
    }
    const { data, error } = await supabaseServer().auth.getUser();
    return error ? null : data.user ?? null;
  } catch (err) {
    console.error('[auth] Failed to resolve request user:', err);
    return null;
  }
}

/** Trusted admin check via the `is_admin` RPC (service role). Fails closed. */
export async function isAdmin(userId: string): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin().rpc('is_admin', { p_user_id: userId });
    if (error) {
      console.error('[auth] is_admin RPC failed:', error);
      return false;
    }
    return data === true;
  } catch (err) {
    console.error('[auth] is_admin check failed:', err);
    return false;
  }
}

export type AuthResult =
  | { ok: true; user: User }
  | { ok: false; response: NextResponse };

export async function requireUser(req?: Request): Promise<AuthResult> {
  const user = await getRequestUser(req);
  if (!user) {
    return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }
  return { ok: true, user };
}

export async function requireAdmin(req?: Request): Promise<AuthResult> {
  const result = await requireUser(req);
  if (!result.ok) return result;
  if (!(await isAdmin(result.user.id))) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  }
  return result;
}

/**
 * For server actions: throws unless the cookie session belongs to an admin.
 * Server actions are public POST endpoints, so every exported action must
 * call this first.
 */
export async function assertAdmin(): Promise<User> {
  const user = await getRequestUser();
  if (!user || !(await isAdmin(user.id))) {
    throw new Error('Forbidden');
  }
  return user;
}
