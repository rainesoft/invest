// Pure helpers for recurring Pro billing (process-recurring-billing). Kept free of Deno and
// network code so they can be unit tested with node --test.

const DAY_MS = 24 * 60 * 60 * 1000;
export const BILLING_PERIOD_DAYS = 30;

/**
 * Paystack reference for one subscription's charge for one billing period.
 * The period is named by its due date, so every period has its own reference (two periods can
 * fall in the same calendar month) and a retry or overlapping run for the same period reuses it:
 * Paystack rejects a duplicate reference, so the same period can never be charged twice.
 * The SUB- prefix is what the Paystack webhook treats as a subscription payment.
 */
export function renewalReference(subscriptionId: string, dueDateIso: string): string {
  const due = new Date(dueDateIso);
  if (Number.isNaN(due.getTime())) throw new Error(`Invalid due date: ${dueDateIso}`);
  return `SUB-${subscriptionId}-${due.toISOString().slice(0, 10).replaceAll('-', '')}`;
}

/**
 * Next due date after a paid period: one period after the old due date, so the billing day
 * doesn't drift with the time the job runs. If that is already past (the subscription was
 * overdue for more than a period), start a fresh period from now instead of charging again at once.
 */
export function nextBillingDate(dueDateIso: string, now: Date): string {
  const next = new Date(new Date(dueDateIso).getTime() + BILLING_PERIOD_DAYS * DAY_MS);
  if (Number.isNaN(next.getTime()) || next.getTime() <= now.getTime()) {
    return new Date(now.getTime() + BILLING_PERIOD_DAYS * DAY_MS).toISOString();
  }
  return next.toISOString();
}

export type ChargeOutcome = 'paid' | 'pending' | 'failed';

/**
 * Maps a Paystack transaction status (from charge_authorization or transaction/verify) to what
 * billing does next. Only a definite failure downgrades the customer; anything still in progress
 * (pending, ongoing, send_otp, ...) is left for the webhook or the next run to settle.
 */
export function chargeOutcome(paystackStatus: unknown): ChargeOutcome {
  const status = String(paystackStatus ?? '').toLowerCase();
  if (status === 'success') return 'paid';
  if (status === 'failed' || status === 'abandoned' || status === 'reversed') return 'failed';
  return 'pending';
}
