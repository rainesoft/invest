// Public track record for the landing page: a plain summary of every published signal, wins and
// losses alike. A signal counts as scored once resolve-outcomes gives it a net R result (it
// reached its entry); signals that never filled are counted separately, not as wins or losses.

/** Below this many scored signals the record is too small to judge, and the page says so. */
export const MIN_SCORED_FOR_JUDGEMENT = 30;

export interface PublishedSignalRow {
  status: string | null;
  r_multiple: number | string | null;
  published_at: string | null;
}

export interface TrackRecordSummary {
  published: number;
  scored: number;
  wins: number;
  losses: number;
  /** Signals that closed without a result: never reached entry, or were invalid. */
  notFilled: number;
  /** Published and still waiting to fill or close. */
  open: number;
  totalR: number;
  /** Average net R per scored signal, or null with nothing scored. */
  averageR: number | null;
  since: string | null;
  enoughToJudge: boolean;
}

const CLOSED_WITHOUT_RESULT = new Set(['EXPIRED', 'CANCELLED', 'CANCELED', 'INVALID']);

export function summarizeTrackRecord(rows: PublishedSignalRow[]): TrackRecordSummary {
  let scored = 0, wins = 0, losses = 0, notFilled = 0, open = 0, totalR = 0;
  let since: string | null = null;

  for (const row of rows) {
    if (row.published_at && (!since || row.published_at < since)) since = row.published_at;
    const r = row.r_multiple === null || row.r_multiple === undefined ? NaN : Number(row.r_multiple);
    if (Number.isFinite(r)) {
      scored++;
      totalR += r;
      if (r > 0) wins++; else losses++;
    } else if (CLOSED_WITHOUT_RESULT.has(String(row.status ?? '').toUpperCase())) {
      notFilled++;
    } else {
      open++;
    }
  }

  return {
    published: rows.length,
    scored,
    wins,
    losses,
    notFilled,
    open,
    totalR: Math.round(totalR * 100) / 100,
    averageR: scored ? Math.round((totalR / scored) * 100) / 100 : null,
    since,
    enoughToJudge: scored >= MIN_SCORED_FOR_JUDGEMENT,
  };
}

/** "+1.25R" / "-0.40R" / "0.00R". */
export function formatR(r: number): string {
  const fixed = r.toFixed(2);
  return `${r > 0 ? '+' : ''}${fixed === '-0.00' ? '0.00' : fixed}R`;
}
