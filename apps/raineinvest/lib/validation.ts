import { NextResponse } from 'next/server';
import { z } from 'zod';

/** Row ids in the invest schema are UUIDs. */
export const uuidSchema = z.string().uuid();

type Shape = { ok?: boolean };

/** A 400 response. `ok: true` adds `ok: false` for routes whose replies carry it. */
export function badRequest(message: string, shape: Shape = {}) {
  return NextResponse.json(shape.ok ? { ok: false, error: message } : { error: message }, { status: 400 });
}

/** The first problem in a failed parse, as a short message. */
export function issueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'Invalid request';
  const path = issue.path.join('.');
  return path ? `${path}: ${issue.message}` : issue.message;
}

type Parsed<T> = { data: T; response?: undefined } | { data?: undefined; response: NextResponse };

/**
 * Reads the JSON body and checks it against `schema`. Returns the data, or a
 * 400 response to send back as it is. With `emptyAs`, a missing or unreadable
 * body is treated as that value instead of being refused.
 */
export async function parseJsonBody<S extends z.ZodTypeAny>(
  req: Request,
  schema: S,
  opts: Shape & { emptyAs?: unknown } = {},
): Promise<Parsed<z.infer<S>>> {
  const raw = await req.json().catch(() => undefined);
  const body = raw === undefined && 'emptyAs' in opts ? opts.emptyAs : raw;
  if (body === undefined) return { response: badRequest('Request body must be JSON', opts) };
  const result = schema.safeParse(body);
  if (!result.success) return { response: badRequest(issueMessage(result.error), opts) };
  return { data: result.data };
}

/** Checks a route's `[id]` segment. Returns a 400 response when it is not a UUID. */
export function invalidId(id: string, shape: Shape = {}): NextResponse | null {
  return uuidSchema.safeParse(id).success ? null : badRequest('invalid id', shape);
}
