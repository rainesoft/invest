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

/**
 * Rejections that are deliberate stand-asides, not filters that can break silently:
 * the signal-discipline rules (trend agreement, one idea per symbol and side,
 * concentration limit) and the calendar gates. A quiet or choppy market can make
 * them reject everything for hours, which is the system working.
 */
const STAND_ASIDE_CATEGORIES = [
  /^Trend agreement/i,
  /^One idea per symbol and side/i,
  /^Concentration limit/i,
  /^Skipped/i,
  /^Late-Week Swing Freeze/i,
];

export function isStandAsideCategory(category: string): boolean {
  return STAND_ASIDE_CATEGORIES.some((re) => re.test(category));
}

export interface PipelineFinding {
  /** "issue" makes agent-sre unhealthy and alerts; "notice" is reported only. */
  severity: "issue" | "notice";
  message: string;
}

/**
 * The agents ran but nothing reached the AI. When one filter rejected most of the
 * setups it is probably broken (the RVOL bug of 18 Dec): an issue. When the top
 * reason is a deliberate stand-aside rule, it is a notice.
 */
export function pipelineStarvation(s: PipelineStats): PipelineFinding | null {
  if (s.runs < 6 || s.aiReached > 0 || s.preAiReasons.length < 6) return null;
  const counts = new Map<string, number>();
  for (const r of s.preAiReasons) counts.set(reasonCategory(r), (counts.get(reasonCategory(r)) ?? 0) + 1);
  const [top, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const share = Math.round((n / s.preAiReasons.length) * 100);
  if (isStandAsideCategory(top)) {
    return {
      severity: "notice",
      message: `ℹ️ Nothing reached the AI in ${s.windowHours}h (${s.runs} runs): ${share}% of ${s.preAiReasons.length} ` +
        `rejections were the "${top}" rule standing aside.`,
    };
  }
  return {
    severity: "issue",
    message: `🚨 <b>Signal Pipeline Starved:</b> ${s.runs} agent runs in ${s.windowHours}h and nothing reached the AI step. ` +
      `${share}% of ${s.preAiReasons.length} rejections were "${top}". Check that filter for a bug.`,
  };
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

/**
 * raine-news (managed news analyst, shadow) runs every weekday hour 06:07-20:07 UTC
 * (raine-news-hourly; the forex majors at :37 in raine-news-fx-hourly)
 * and writes NEWS_ANALYST_SHADOW rows to market_context. Alert when they stop.
 */
export function newsShadowGapIssue(now: Date, lastShadow: Date | null): string | null {
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  if (day < 1 || day > 5 || hour < 9 || hour > 21) return null;
  const gapH = lastShadow ? (now.getTime() - lastShadow.getTime()) / 3_600_000 : Infinity;
  if (gapH <= 3) return null;
  return `⚠️ <b>News Analyst Silent:</b> no raine-news assessment for ${Number.isFinite(gapH) ? gapH.toFixed(1) + "h" : "ever"}. ` +
    `Check the raine-news-hourly deployment (managed-agents workflow, status).`;
}

/** One "all OK" message a day, so silence itself means agent-sre has stopped. */
export function isDailyDigestRun(now: Date): boolean {
  return now.getUTCHours() === 7;
}

/**
 * True for an HTTP response that a function sent on purpose to say it skipped a cycle,
 * such as agent-trade's 503 `{"ok":false,"skipped":"broker read failed"}` when a MetaAPI
 * read fails. Those are recorded as REVERSE_SYNC_SKIPPED and are not faults.
 */
export function isDeliberateSkip(e: { status_code?: number | null; content?: string | null; error_msg?: string | null }): boolean {
  if (e.error_msg || e.status_code !== 503) return false;
  try {
    const body = JSON.parse(String(e.content ?? ""));
    return body?.ok === false && typeof body?.skipped === "string" && body.skipped.length > 0;
  } catch {
    return false;
  }
}
