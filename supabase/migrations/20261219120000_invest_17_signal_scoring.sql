-- invest 17: honest scoring of live signals and per-segment expectancy.
--
-- resolve-outcomes now scores every published signal once with the backtest harness's fill and
-- exit model (packages/backtest/live-scoring.ts): fills only after creation, stop-first on
-- ambiguous bars, real exit prices, and spread + slippage charged in R. r_multiple is NET of costs
-- and stays null for orders that never filled.
-- Touches only the invest schema.

alter table invest.trade_opportunities
  add column if not exists setup_type text,
  add column if not exists filled_at timestamptz,
  add column if not exists fill_price numeric,
  add column if not exists exit_price numeric,
  add column if not exists exit_reason text,
  add column if not exists gross_r numeric,
  add column if not exists cost_r numeric,
  add column if not exists scored_at timestamptz,
  add column if not exists published_at timestamptz,
  add column if not exists edge_shadow boolean not null default false;

-- published_at: first time a signal became APPROVED (what subscribers saw). Scoring keys on this,
-- not on status, because agents later flip published signals to EXPIRED, REJECTED or WON.
create or replace function invest.stamp_trade_opportunity_published()
returns trigger
language plpgsql
set search_path = invest, pg_temp
as $$
begin
  if new.status = 'APPROVED' and new.published_at is null then
    new.published_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists invest_stamp_published on invest.trade_opportunities;
create trigger invest_stamp_published
  before insert or update of status on invest.trade_opportunities
  for each row execute function invest.stamp_trade_opportunity_published();

-- Backfill: anything not rejected at creation was published when it was created. A signal the
-- AI invalidated after publishing was published too.
update invest.trade_opportunities
set published_at = created_at
where published_at is null
  and (status not in ('REJECTED', 'PENDING_APPROVAL') or ai_risks like 'Invalidated by AI Risk Officer%');

comment on column invest.trade_opportunities.r_multiple is 'Net R after spread and slippage, from packages/backtest/live-scoring.ts. Null when the order never filled.';
comment on column invest.trade_opportunities.scored_at is 'When resolve-outcomes scored this signal. Null means not scored yet.';
comment on column invest.trade_opportunities.edge_shadow is 'Kept out of publication by the edge gate (packages/strategy/edge-gate.ts). Still scored, so the segment can recover.';
comment on column invest.trade_opportunities.setup_type is 'Setup family that produced the signal (e.g. PIVOT_REJECTION), for per-segment expectancy.';

create index if not exists trade_opportunities_unscored_idx
  on invest.trade_opportunities (created_at)
  where scored_at is null and (published_at is not null or edge_shadow);

-- Expectancy per segment, published and shadow signals together (the gate needs both).
-- Filled trades only; unfilled orders are counted separately.
-- t_stat = expectancy / standard error; a segment has a demonstrated edge when n >= 30 and t_stat >= 2,
-- and a demonstrated loss when n >= 30 and t_stat <= -1 (see packages/strategy/edge-gate.ts).
create or replace view invest.signal_segment_performance
with (security_invoker = true) as
select
  coalesce(source, 'unknown') as source,
  symbol,
  timeframe,
  side,
  coalesce(setup_type, 'UNTYPED') as setup_type,
  count(*) filter (where filled_at is not null) as trades,
  count(*) filter (where filled_at is not null and edge_shadow) as shadow_trades,
  count(*) filter (where scored_at is not null and filled_at is null) as unfilled,
  count(*) filter (where filled_at is not null and r_multiple > 0) as wins,
  round(avg(r_multiple) filter (where filled_at is not null), 3) as expectancy_r,
  round(stddev_samp(r_multiple) filter (where filled_at is not null), 3) as stddev_r,
  round(
    avg(r_multiple) filter (where filled_at is not null)
    / nullif(stddev_samp(r_multiple) filter (where filled_at is not null) / sqrt(count(*) filter (where filled_at is not null))::numeric, 0),
    2
  ) as t_stat,
  round(sum(r_multiple) filter (where filled_at is not null), 2) as total_r,
  round(avg(cost_r) filter (where filled_at is not null), 3) as avg_cost_r,
  max(closed_at) as last_closed_at
from invest.trade_opportunities
where scored_at is not null and (published_at is not null or edge_shadow)
group by 1, 2, 3, 4, 5;

revoke all on invest.signal_segment_performance from anon, authenticated;
grant select on invest.signal_segment_performance to service_role;
