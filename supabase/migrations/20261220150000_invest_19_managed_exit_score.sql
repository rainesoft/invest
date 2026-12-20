-- invest 19: managed-exit score next to the published track record.
--
-- resolve-outcomes can score every signal a second way, for comparison only: 50% of the position
-- closes at TP1 and the stop on the rest moves to breakeven (packages/backtest/live-scoring.ts,
-- scoreManaged). The published outcome (status, r_multiple, gross_r, cost_r) is unchanged.
-- The function writes these columns only when SCORE_MANAGED_EXIT=true, so apply this migration
-- before setting that variable. Both columns are nullable; nothing reads them yet.
-- Touches only the invest schema.

alter table invest.trade_opportunities
  add column if not exists managed_r numeric,
  add column if not exists managed_exit_reason text;

comment on column invest.trade_opportunities.managed_r is
  'Net R after costs if 50% were closed at TP1 and the rest moved to breakeven. Comparison only; the track record uses r_multiple.';
comment on column invest.trade_opportunities.managed_exit_reason is
  'Exit of the managed-exit score: TP1+TAKE_PROFIT, TP1+BREAKEVEN, TP1+TTL, or the single-exit reason when TP1 was not reached.';
