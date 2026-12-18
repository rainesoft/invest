-- invest 15: score managed-analyst proposals.
-- expires_at: when an unfilled limit order is pulled (its lifetime, or earlier
--             when US news or the US cash open comes first).
-- filled_at:  when the order filled, set by the outcome resolver.
-- outcome CANCELLED: the target was reached before the order filled.
-- Touches only invest.analyst_proposals.

alter table invest.analyst_proposals
  add column if not exists expires_at timestamptz,
  add column if not exists filled_at timestamptz;

alter table invest.analyst_proposals drop constraint if exists analyst_proposals_outcome_check;
alter table invest.analyst_proposals add constraint analyst_proposals_outcome_check
  check (outcome in ('WON', 'LOST', 'EXPIRED', 'NOT_FILLED', 'CANCELLED'));

comment on column invest.analyst_proposals.expires_at is 'When an unfilled order is pulled; null means created_at plus the profile''s order lifetime.';
comment on column invest.analyst_proposals.filled_at is 'When the order filled, per packages/strategy/analyst-outcome.ts.';
