// Who may see a signal's trade levels while it is still actionable.
// Paying Alpha subscribers and admins get signals live; everyone else gets them
// after FREE_SIGNAL_DELAY_HOURS. The database applies the same rule through
// invest.has_live_signal_access() on trade_opportunities.

export const FREE_SIGNAL_DELAY_HOURS = 4;

export interface SubscriptionRow {
  user_id: string;
  plan_tier: string | null;
  status: string | null;
}

/** An active Alpha ("pro") subscription. */
export function isPaidSubscription(sub: SubscriptionRow | null | undefined): boolean {
  return Boolean(sub && sub.plan_tier === "pro" && sub.status === "active");
}

export interface TelegramRecipient {
  user_id: string;
  telegram_chat_id: string | null;
  is_admin?: boolean | null;
  is_master_account?: boolean | null;
}

/** Splits Telegram-connected users into those who get full levels and those who get a teaser. */
export function splitSignalRecipients(
  recipients: TelegramRecipient[],
  subscriptions: SubscriptionRow[],
  adminUserIds: Iterable<string> = [],
): { full: string[]; teaser: string[] } {
  const paid = new Set(subscriptions.filter(isPaidSubscription).map((s) => s.user_id));
  const admins = new Set(adminUserIds);
  const full = new Set<string>();
  const teaser = new Set<string>();
  for (const r of recipients) {
    const chatId = r.telegram_chat_id?.trim();
    if (!chatId) continue;
    const live = paid.has(r.user_id) || admins.has(r.user_id) || Boolean(r.is_admin) || Boolean(r.is_master_account);
    (live ? full : teaser).add(chatId);
  }
  // A chat linked to both a paid and a free account gets the full signal only.
  for (const id of full) teaser.delete(id);
  return { full: [...full], teaser: [...teaser] };
}
