-- invest_21: execute-only shadow signals (21 Dec 2026).
--
-- With EXECUTE_TIERS set, agent-day and agent-swing store a shadow S/A signal as APPROVED with
-- edge_shadow = true, so the APPROVED trigger sends it to agent-trade for the owner's account.
-- Such a row was never published, so:
--   1. published_at is not stamped for edge_shadow rows (track record, landing page, scoring keys);
--   2. customers cannot read edge_shadow rows at all. Admins and the service role still can.
-- Touches only the invest schema.

create or replace function invest.stamp_trade_opportunity_published()
returns trigger
language plpgsql
set search_path = invest, pg_temp
as $$
begin
  if new.status = 'APPROVED' and new.published_at is null and not coalesce(new.edge_shadow, false) then
    new.published_at := now();
  end if;
  return new;
end;
$$;

drop policy if exists "Users can view opportunities" on invest.trade_opportunities;
create policy "Users can view opportunities" on invest.trade_opportunities
  for select to authenticated
  using (
    (
      not edge_shadow
      and (created_at <= (now() - interval '4 hours') or (select invest.has_live_signal_access()))
    )
    or exists (select 1 from invest.users u where u.id = (select auth.uid()) and u.is_admin)
  );
