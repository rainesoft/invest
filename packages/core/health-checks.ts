/**
 * Decision rules for agent-sre's product-level health checks. Pure functions:
 * agent-sre gathers the numbers, these decide whether they are a problem.
 * Each returns an alert line (HTML, for Telegram) or null.
 */

/** "Zero-Token Pre-Filter: Anemic relative volume (RVOL 3% < 65%...)" -> "Anemic relative volume". */
export function reasonCategory(reason: string | null | undefined): string {
  let r = String(reason ?? "").trim();
  r = r.replace(/^(REJECTED:\s*)?(Zero-Token Pre-Filter:\s*)?/i, "");
  const cut = r.search(/[(.:]/);
  const head = (cut > 0 ? r.slice(0, cut) : r).replace(/\d+(\.\d+)?%?/g, "").replace(/\s+/g, " ").trim();
  return head.slice(0, 80) || "unknown";
}

export interface PipelineStats {
  /** agent-day / agent-swing research runs in the window. */
  runs: number;
  /** Setups that reached the AI step (approved or rejected by the AI). */
  aiReached: number;
  /** Reasons for setups rejected before the AI step. */
  preAiReasons: string[];
  windowHours: number;
}

/** The agents ran but nothing reached the AI: one filter is probably broken (the RVOL bug of 18 Dec). */
export function pipelineStarvation(s: PipelineStats): string | null {
  if (s.runs < 6 || s.aiReached > 0 || s.preAiReasons.length < 6) return null;
  const counts = new Map<string, number>();
  for (const r of s.preAiReasons) counts.set(reasonCategory(r), (counts.get(reasonCategory(r)) ?? 0) + 1);
  const [top, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const share = Math.round((n / s.preAiReasons.length) * 100);
  return `🚨 <b>Signal Pipeline Starved:</b> ${s.runs} agent runs in ${s.windowHours}h and nothing reached the AI step. ` +
    `${share}% of ${s.preAiReasons.length} rejections were "${top}". Check that filter for a bug.`;
}

/** Signals were made but nobody could receive them on Telegram. */
export function undeliveredSignals(signals: number, telegramChats: number): string | null {
  if (signals === 0 || telegramChats > 0) return null;
  return `⚠️ <b>Signals Reaching No One:</b> ${signals} A/S-Tier signal(s) in 24h, but no account has Telegram connected.`;
}

export interface WebhookInfo {
  url?: string;
  pending_update_count?: number;
  last_error_date?: number;
  last_error_message?: string;
}

/** The Telegram bot must point at telegram-webhook, or "Connect Telegram" silently does nothing. */
export function telegramWebhookIssue(info: WebhookInfo | null, now: Date = new Date()): string | null {
  if (!info) return `⚠️ <b>Telegram Bot Unreachable:</b> getWebhookInfo failed; check TELEGRAM_BOT_TOKEN.`;
  if (!info.url || !info.url.includes("/functions/v1/telegram-webhook")) {
    return `🚨 <b>Telegram Webhook Not Set:</b> the bot's webhook is "${info.url || "none"}", not telegram-webhook. Users cannot connect.`;
  }
  const errAgeH = info.last_error_date ? (now.getTime() / 1000 - info.last_error_date) / 3600 : null;
  if (errAgeH !== null && errAgeH < 2) {
    return `⚠️ <b>Telegram Webhook Errors:</b> last error ${errAgeH.toFixed(1)}h ago: ${String(info.last_error_message ?? "").slice(0, 150)}`;
  }
  if ((info.pending_update_count ?? 0) > 50) {
    return `⚠️ <b>Telegram Backlog:</b> ${info.pending_update_count} updates waiting for telegram-webhook.`;
  }
  return null;
}

/** Signups whose confirmation email was not acted on for a day: the email is probably not arriving. */
export function unconfirmedSignupsIssue(stuck: number): string | null {
  if (stuck < 3) return null;
  return `⚠️ <b>Signup Emails Not Arriving?</b> ${stuck} RaineInvest signups from the last 7 days are still unconfirmed after 24h. ` +
    `Check the shared project's Auth email provider.`;
}

/**
 * The managed analyst should write rows every weekday hour 07-17 UTC (intraday) and
 * Sunday-Thursday 22:40 UTC (swing). Alert when its rows stop.
 */
export function analystGapIssue(now: Date, lastIntraday: Date | null, lastSwing: Date | null): string | null {
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  const weekday = day >= 1 && day <= 5;
  if (weekday && hour >= 9 && hour <= 18) {
    const gapH = lastIntraday ? (now.getTime() - lastIntraday.getTime()) / 3_600_000 : Infinity;
    if (gapH > 3) {
      return `⚠️ <b>Managed Analyst Silent:</b> no intraday assessment for ${Number.isFinite(gapH) ? gapH.toFixed(1) + "h" : "ever"}. ` +
        `Check the analyst-intraday deployment.`;
    }
  }
  if (day >= 2 && day <= 5) {
    const gapH = lastSwing ? (now.getTime() - lastSwing.getTime()) / 3_600_000 : Infinity;
    if (gapH > 50) {
      return `⚠️ <b>Managed Analyst Silent:</b> no swing assessment for ${Number.isFinite(gapH) ? gapH.toFixed(0) + "h" : "ever"}. ` +
        `Check the analyst-swing deployment.`;
    }
  }
  return null;
}

/** One "all OK" message a day, so silence itself means agent-sre has stopped. */
export function isDailyDigestRun(now: Date): boolean {
  return now.getUTCHours() === 7;
}
