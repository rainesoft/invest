import { computeHash } from "./hash.ts";

export interface AuditEntry {
  actor_type: string;
  actor_id?: string;
  action: string;
  entity_type?: string;
  entity_id?: string;
  payload_json?: Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Hash-chains `entry` onto the newest audit_log row: sha256(prevHash + JSON(entry)). */
async function chainHash(supabase: any, entry: unknown): Promise<string> {
  const { data: last } = await supabase
    .from("audit_log")
    .select("hash")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const prevHash = last?.hash ?? "";
  return computeHash(prevHash + JSON.stringify(entry));
}

function auditRow(entry: AuditEntry, hash: string) {
  const cleanEntry: any = { ...entry, hash };
  if (cleanEntry.entity_id && !UUID_RE.test(cleanEntry.entity_id)) {
    delete cleanEntry.entity_id;
  }
  if (cleanEntry.actor_id && !UUID_RE.test(cleanEntry.actor_id)) {
    delete cleanEntry.actor_id;
  }
  return cleanEntry;
}

/** Inserts a hash-chained audit_log row. Throws on any error and returns the row hash. */
export async function insertAuditLog(
  supabase: any,
  entry: AuditEntry,
) {
  const hash = await chainHash(supabase, entry);
  const { error } = await supabase.from("audit_log").insert(auditRow(entry, hash));
  if (error) {
    throw new Error(error.message);
  }
  return hash;
}

/**
 * Same row as insertAuditLog, but never throws: an exception is logged as
 * `${logLabel} Failed to insert audit log:` and an insert error is ignored.
 */
export async function insertAuditLogSafe(
  supabase: any,
  entry: AuditEntry,
  logLabel: string,
): Promise<void> {
  try {
    const hash = await chainHash(supabase, entry);
    await supabase.from("audit_log").insert(auditRow(entry, hash));
  } catch (err) {
    console.error(`${logLabel} Failed to insert audit log:`, err);
  }
}

export interface SystemAuditEntry {
  action: string;
  entity_type?: string;
  entity_id?: string;
  actor_id?: string;
  payload_json?: Record<string, any>;
}

export interface SystemAuditOptions {
  /** Log prefix, e.g. "[VPS Poll]". */
  logLabel: string;
  /** Also log the error the insert returns (it is ignored otherwise). */
  logInsertError?: boolean;
}

/**
 * Inserts a SYSTEM audit_log row and never throws. The hash covers `entry` as
 * given; the row gets actor_type "SYSTEM", entity_type defaulting to "system",
 * payload_json defaulting to {}, and entity_id / actor_id only when they are UUIDs.
 */
export async function insertSystemAuditLog(
  supabase: any,
  entry: SystemAuditEntry,
  options: SystemAuditOptions,
): Promise<void> {
  try {
    const hash = await chainHash(supabase, entry);

    const record: any = {
      actor_type: "SYSTEM",
      action: entry.action,
      entity_type: entry.entity_type || "system",
      payload_json: entry.payload_json || {},
      hash,
    };
    if (entry.entity_id && UUID_RE.test(entry.entity_id)) {
      record.entity_id = entry.entity_id;
    }
    if (entry.actor_id && UUID_RE.test(entry.actor_id)) {
      record.actor_id = entry.actor_id;
    }

    const { error: insErr } = await supabase.from("audit_log").insert(record);
    if (insErr && options.logInsertError) {
      console.error(`${options.logLabel} Failed to insert audit log:`, insErr);
    }
  } catch (err) {
    console.error(`${options.logLabel} Failed to insert audit log:`, err);
  }
}
