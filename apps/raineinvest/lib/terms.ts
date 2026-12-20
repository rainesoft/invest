// Version of the Terms of Service and Risk Disclosure at /terms. Change it whenever the terms
// change: the signup form stores the version a user accepted (auth user metadata
// terms_version / terms_accepted_at), so we can tell who agreed to which text.
export const TERMS_VERSION = '2026-12-20';

export const RISK_DISCLAIMER_SHORT =
  'Trading forex, CFDs, metals, indices and crypto is high risk and you can lose all the money you trade with. ' +
  'RaineInvest publishes trade ideas for information only; it is not personal financial advice. ' +
  'You decide and place every trade yourself. Past results, including our scored track record, do not guarantee future results.';

// Hours before free accounts see a full signal. Must match FREE_SIGNAL_DELAY_HOURS in
// packages/core/signal-access.ts (the web app is built on its own and can't import packages/).
export const FREE_SIGNAL_DELAY_HOURS = 4;
