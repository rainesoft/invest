-- invest_13: shadow table for the managed analyst (Claude Managed Agents).
--
-- The managed analyst runs beside agent-day and agent-swing and writes its
-- assessments here only. Nothing reads this table to trade: there are no
-- execution triggers on it, and only the service role can read or write it.
-- Once enough rows exist they are compared with trade_opportunities, and the
-- legacy agents are retired only if the managed analyst does at least as well.
-- Touches the invest schema only.

create table if not exists invest.analyst_proposals (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  profile text not null check (profile in ('intraday', 'swing')),
  symbol text not null,
  timeframe text not null,
  -- Start of the bar the assessment was made in: one row per symbol, profile and bar.
  bar_start timestamptz not null,
  decision text not null check (decision in ('TRADE', 'NO_TRADE')),
  direction text check (direction in ('LONG', 'SHORT')),
  entry_price numeric,
  stop_loss numeric,
  take_profit_1 numeric,
  take_profit_2 numeric,
  confidence numeric not null check (confidence >= 0 and confidence <= 95),
  reward_risk numeric,
  strategy text,
  summary text not null,
  risks text,
  -- Server-side check result: accepted, or refused with the reason.
  check_status text not null check (check_status in ('ACCEPTED', 'REFUSED')),
  check_error text,
  -- What the model was shown: price, ATR, trends and the bar time.
  market_ref jsonb not null default '{}'::jsonb,
  run_label text,
  -- Filled in later by the outcome resolver.
  outcome text check (outcome in ('WON', 'LOST', 'EXPIRED', 'NOT_FILLED')),
  outcome_at timestamptz,
  r_multiple numeric,
  constraint analyst_proposals_one_per_bar unique (symbol, profile, bar_start)
);

create index if not exists analyst_proposals_created_idx on invest.analyst_proposals (created_at desc);
create index if not exists analyst_proposals_open_idx on invest.analyst_proposals (symbol)
  where decision = 'TRADE' and check_status = 'ACCEPTED' and outcome is null;

alter table invest.analyst_proposals enable row level security;
-- No policies: anon and authenticated get nothing; the service role bypasses RLS.
revoke all on table invest.analyst_proposals from anon, authenticated;

comment on table invest.analyst_proposals is
  'Shadow assessments from the managed analyst (Claude Managed Agents). Never executed.';
