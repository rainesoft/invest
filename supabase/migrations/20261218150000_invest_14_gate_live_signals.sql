-- invest 14: live signals for paying subscribers only.
-- Before: every signed-in user could read every trade_opportunities row through the
-- API, levels included, the moment it was created; the dashboard only blurred them.
-- After: active Alpha ("pro") subscribers and admins read signals live; everyone else
-- reads a signal once it is 4 hours old (FREE_SIGNAL_DELAY_HOURS in
-- packages/core/signal-access.ts). Service-role callers (agents, server routes) are
-- unaffected.

CREATE OR REPLACE FUNCTION invest.has_live_signal_access() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = invest, pg_temp AS $$
  SELECT EXISTS (
      SELECT 1 FROM invest.user_subscriptions s
      WHERE s.user_id = auth.uid() AND s.plan_tier = 'pro' AND s.status = 'active'
    )
    OR EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin)
    OR EXISTS (
      SELECT 1 FROM invest.user_risk_settings r
      WHERE r.user_id = auth.uid() AND (r.is_admin OR r.is_master_account)
    );
$$;

REVOKE EXECUTE ON FUNCTION invest.has_live_signal_access() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION invest.has_live_signal_access() TO authenticated;

DROP POLICY IF EXISTS "Users can view opportunities" ON invest.trade_opportunities;
CREATE POLICY "Users can view opportunities" ON invest.trade_opportunities
  FOR SELECT TO authenticated
  USING (created_at <= now() - interval '4 hours' OR (SELECT invest.has_live_signal_access()));
