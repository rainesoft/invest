-- Security hardening ported from draft PR #44 (written for "public", which RaineInvest no
-- longer uses). Migrations 04, 05, 07, 08 and 12 already brought over most of it: RLS on every
-- table, money RPCs callable by service_role only, pinned search_path, fail-closed webhook
-- triggers. This migration closes what was still open on 20 Dec 2026.
-- Touches only schema "invest". Safe to run more than once.

-- ─── 1. user_risk_settings: users cannot write privileged columns ───
-- The "Users can manage their own risk settings" policy allows ALL on a user's own row, and the
-- guard trigger only stopped users switching on live or automatic trading. A signed-in user could
-- therefore call the REST API directly and set, on their own row:
--   is_master_account  -> skips the capital-from-wallet rule, receives full Telegram levels
--                         without a subscription, and is picked as the master by agent-trade,
--                         vps-poll, vps-history and agent-sre;
--   high_water_mark_equity / daily_starting_equity -> the performance-fee base and the daily
--                         drawdown breaker;
--   is_admin, vps_last_heartbeat, max_volume_per_trade, max_spread_points, telegram_bot_token,
--   and telegram_chat_id (pointing alerts at someone else's chat).
-- Admins and the service role (edge functions, /api/settings' service client) are unaffected.
-- The columns the app writes with a user session (risk fractions, broker choice, Alpaca keys,
-- trading toggles, telegram_link_token, clearing telegram_chat_id) stay writable.
CREATE OR REPLACE FUNCTION invest.guard_live_trading_switches() RETURNS trigger
  LANGUAGE plpgsql SET search_path = invest, pg_temp AS $$
DECLARE
  old_row invest.user_risk_settings%ROWTYPE;
  has_old boolean := false;
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    old_row := OLD;
    has_old := true;
  ELSE
    -- An upsert runs the INSERT trigger first, even when the row already exists.
    SELECT * INTO old_row FROM invest.user_risk_settings s WHERE s.user_id = NEW.user_id;
    has_old := FOUND;
  END IF;

  IF (NEW.is_live_execution_enabled AND NOT COALESCE(old_row.is_live_execution_enabled, false))
     OR (NEW.auto_trade_enabled AND NOT COALESCE(old_row.auto_trade_enabled, false)) THEN
    RAISE EXCEPTION 'Only an admin can turn on live or automatic trading' USING ERRCODE = '42501';
  END IF;

  IF NOT has_old THEN
    -- New row from a user session: privileged columns start at their defaults.
    NEW.is_admin := false;
    NEW.is_master_account := false;
    NEW.high_water_mark_equity := 0;
    NEW.daily_starting_equity := NULL;
    NEW.vps_last_heartbeat := NULL;
    NEW.max_volume_per_trade := 50;
    NEW.max_spread_points := 50;
    NEW.telegram_bot_token := NULL;
    NEW.telegram_chat_id := NULL;
    RETURN NEW;
  END IF;

  IF NEW.is_admin IS DISTINCT FROM old_row.is_admin
     OR NEW.is_master_account IS DISTINCT FROM old_row.is_master_account
     OR NEW.high_water_mark_equity IS DISTINCT FROM old_row.high_water_mark_equity
     OR NEW.daily_starting_equity IS DISTINCT FROM old_row.daily_starting_equity
     OR NEW.vps_last_heartbeat IS DISTINCT FROM old_row.vps_last_heartbeat
     OR NEW.max_volume_per_trade IS DISTINCT FROM old_row.max_volume_per_trade
     OR NEW.max_spread_points IS DISTINCT FROM old_row.max_spread_points
     OR NEW.telegram_bot_token IS DISTINCT FROM old_row.telegram_bot_token
     OR (NEW.telegram_chat_id IS DISTINCT FROM old_row.telegram_chat_id AND NEW.telegram_chat_id IS NOT NULL) THEN
    RAISE EXCEPTION 'These risk settings can only be changed by an admin' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS guard_live_trading_switches ON invest.user_risk_settings;
CREATE TRIGGER guard_live_trading_switches
  BEFORE INSERT OR UPDATE ON invest.user_risk_settings
  FOR EACH ROW EXECUTE FUNCTION invest.guard_live_trading_switches();

-- ─── 2. system_settings: readable by admins only ───
-- "Allow read for all" (role public) exposed internal state to anonymous visitors, including
-- treasury_status (broker free margin and solvency ratio). Only the admin pages read this table
-- with a user session; edge functions use the service role, which bypasses RLS.
DROP POLICY IF EXISTS "Allow read for all" ON invest.system_settings;
DROP POLICY IF EXISTS "Admins can read settings" ON invest.system_settings;
CREATE POLICY "Admins can read settings" ON invest.system_settings
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin));

-- The insert/update policies applied to role "public" (anon included); scope them to signed-in admins.
DROP POLICY IF EXISTS "Allow insert for admins" ON invest.system_settings;
CREATE POLICY "Allow insert for admins" ON invest.system_settings
  FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin));
DROP POLICY IF EXISTS "Allow update for admins" ON invest.system_settings;
CREATE POLICY "Allow update for admins" ON invest.system_settings
  FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin))
  WITH CHECK (EXISTS (SELECT 1 FROM invest.users u WHERE u.id = auth.uid() AND u.is_admin));

-- ─── 3. Anonymous visitors never write to invest ───
-- RLS already blocks every anon write (no policy grants one); revoking the default table
-- privileges means a future permissive policy cannot open one by accident.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA invest FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA invest REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLES FROM anon;

-- ─── 4. Remove the disabled admin-by-email bootstrap ───
-- Its body is "IF false THEN ..." and no trigger uses it. Admins are granted by hand.
DROP FUNCTION IF EXISTS invest.handle_admin_creation();
