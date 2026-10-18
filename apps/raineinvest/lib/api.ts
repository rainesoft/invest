import 'server-only';
import { NextResponse } from 'next/server';

/**
 * Logs the real error server-side and returns a generic message to the
 * client. Never forward raw DB / edge-function error text to callers.
 */
export function errorResponse(
  context: string,
  err: unknown,
  message = 'Internal server error',
  status = 500,
) {
  console.error(`[${context}]`, err);
  return NextResponse.json({ error: message }, { status });
}

/** Reads a JSON body, returning `undefined` when it is missing or malformed. */
export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}
