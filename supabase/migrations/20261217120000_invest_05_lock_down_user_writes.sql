-- Limits what signed-in users and anonymous callers can write directly.
-- Edge functions and server routes use the service role and are not affected.
-- Touches only schema "invest". Safe to run more than once.

-- ─── user_risk_settings: users may write their preferences, nothing else ───
-- Not writable by users: is_admin, is_master_account, vps_last_heartbeat,
-- daily_starting_equity, and any column added later.
REVOKE ALL ON invest.user_risk_settings FROM anon, authenticated;
GRANT SELECT ON invest.user_risk_settings TO authenticated;
GRANT INSERT (
  user_id, portfolio_capital, risk_per_trade_pct, max_portfolio_heat_pct, max_drawdown_pct,
  max_daily_drawdown_pct, high_water_mark_equity, max_spread_points, max_volume_per_trade,
  active_broker, alpaca_key, alpaca_secret, is_live_execution_enabled, auto_trade_enabled,
  sync_trailing_stops, auto_trade_tiers, use_partial_profit_taking, telegram_chat_id, telegram_link_token
), UPDATE (
  user_id, portfolio_capital, risk_per_trade_pct, max_portfolio_heat_pct, max_drawdown_pct,
  max_daily_drawdown_pct, high_water_mark_equity, max_spread_points, max_volume_per_trade,
  active_broker, alpaca_key, alpaca_secret, is_live_execution_enabled, auto_trade_enabled,
  sync_trailing_stops, auto_trade_tiers, use_partial_profit_taking, telegram_chat_id, telegram_link_token
) ON invest.user_risk_settings TO authenticated;

-- Orders go to one shared broker account, so only an admin may switch on live
-- or automatic trading. Turning them off, or saving them unchanged, is allowed.
-- Must stay SECURITY INVOKER: it relies on current_user being the caller's role.
CREATE OR REPLACE FUNCTION invest.guard_live_trading_switches() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = invest, pg_temp AS $$
DECLARE
  was_live boolean;
  was_auto boolean;
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    was_live := OLD.is_live_execution_enabled;
    was_auto := OLD.auto_trade_enabled;
  ELSE
    -- An upsert runs the INSERT trigger first, even when the row already exists.
    SELECT s.is_live_execution_enabled, s.auto_trade_enabled INTO was_live, was_auto
    FROM invest.user_risk_settings s WHERE s.user_id = NEW.user_id;
  END IF;

  IF (NEW.is_live_execution_enabled AND NOT COALESCE(was_live, false))
     OR (NEW.auto_trade_enabled AND NOT COALESCE(was_auto, false)) THEN
    RAISE EXCEPTION 'Only an admin can turn on live or automatic trading' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS guard_live_trading_switches ON invest.user_risk_settings;
CREATE TRIGGER guard_live_trading_switches
  BEFORE INSERT OR UPDATE ON invest.user_risk_settings
  FOR EACH ROW EXECUTE FUNCTION invest.guard_live_trading_switches();

-- ─── Admin policies: trust only invest.users.is_admin ───
DROP POLICY IF EXISTS "Admins can insert opportunities" ON invest.trade_opportunities;
CREATE POLICY "Admins can insert opportunities" ON invest.trade_opportunities FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin));

DROP POLICY IF EXISTS "Admins can update opportunities" ON invest.trade_opportunities;
CREATE POLICY "Admins can update opportunities" ON invest.trade_opportunities FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin))
  WITH CHECK (EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin));

DROP POLICY IF EXISTS "Admins can view agent verdicts" ON invest.agent_verdicts;
CREATE POLICY "Admins can view agent verdicts" ON invest.agent_verdicts FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin));

-- ─── Deposits and withdrawals: created only by the server ───
-- /api/wallet/deposit and invest.request_withdrawal() already do this.
DROP POLICY IF EXISTS "Users can create deposit requests" ON invest.deposit_requests;
DROP POLICY IF EXISTS "Users can create withdrawal requests" ON invest.withdrawal_requests;

-- ─── Agent tables: written only by the agents (service role bypasses RLS) ───
DROP POLICY IF EXISTS "Enable all for service role" ON invest.market_context;
DROP POLICY IF EXISTS "Enable insert for service role" ON invest.trade_watchlists;
DROP POLICY IF EXISTS "Enable update for service role" ON invest.trade_watchlists;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON invest.market_context, invest.trade_watchlists FROM anon, authenticated;
