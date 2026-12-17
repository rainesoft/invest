-- A customer's trading capital is their USD wallet balance: cleared deposits,
-- plus or minus trading results, minus withdrawals. Nobody types it in.
-- The master account is different: its capital is the broker balance, which
-- exness-history-sync and vps-poll keep up to date.
-- Touches only schema "invest". Safe to run more than once. Run after invest_05.

ALTER TABLE invest.user_risk_settings ALTER COLUMN portfolio_capital SET DEFAULT 0;
REVOKE INSERT (portfolio_capital), UPDATE (portfolio_capital) ON invest.user_risk_settings FROM authenticated;

-- ─── Whoever writes the row, a customer's capital is always the wallet balance ───
CREATE OR REPLACE FUNCTION invest.set_customer_capital() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
BEGIN
  IF NOT NEW.is_master_account THEN
    NEW.portfolio_capital := COALESCE((
      SELECT w.balance FROM invest.wallets w
      WHERE w.user_id = NEW.user_id AND w.currency = 'USD' AND NOT w.is_platform AND NOT w.is_revenue
    ), 0);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS set_customer_capital ON invest.user_risk_settings;
CREATE TRIGGER set_customer_capital
  BEFORE INSERT OR UPDATE ON invest.user_risk_settings
  FOR EACH ROW EXECUTE FUNCTION invest.set_customer_capital();

-- ─── When the wallet changes, update capital and the drawdown breakers ───
-- Trading results arrive through allocate_virtual_pnl (a trigger on user_trades),
-- so this runs at trigger depth 2. Anything else is money moving in or out: the
-- breakers are scaled with it, so a withdrawal does not look like a trading loss
-- and a deposit does not hide one.
CREATE OR REPLACE FUNCTION invest.sync_capital_from_wallet() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
DECLARE
  old_balance numeric := 0;
BEGIN
  IF NEW.user_id IS NULL OR NEW.currency <> 'USD' OR NEW.is_platform OR NEW.is_revenue THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    old_balance := OLD.balance;
    IF NEW.balance = old_balance THEN RETURN NULL; END IF;
  END IF;

  IF pg_trigger_depth() > 1 THEN
    UPDATE invest.user_risk_settings SET
      portfolio_capital = NEW.balance,
      high_water_mark_equity = GREATEST(high_water_mark_equity, old_balance, NEW.balance)
    WHERE user_id = NEW.user_id AND NOT is_master_account;
  ELSIF old_balance > 0 THEN
    UPDATE invest.user_risk_settings SET
      portfolio_capital = NEW.balance,
      high_water_mark_equity = high_water_mark_equity * NEW.balance / old_balance,
      daily_starting_equity = daily_starting_equity * NEW.balance / old_balance
    WHERE user_id = NEW.user_id AND NOT is_master_account;
  ELSE
    UPDATE invest.user_risk_settings SET
      portfolio_capital = NEW.balance,
      high_water_mark_equity = NEW.balance,
      daily_starting_equity = NEW.balance
    WHERE user_id = NEW.user_id AND NOT is_master_account;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS sync_capital_from_wallet ON invest.wallets;
CREATE TRIGGER sync_capital_from_wallet
  AFTER INSERT OR UPDATE ON invest.wallets
  FOR EACH ROW EXECUTE FUNCTION invest.sync_capital_from_wallet();

REVOKE EXECUTE ON FUNCTION invest.set_customer_capital(), invest.sync_capital_from_wallet()
  FROM PUBLIC, anon, authenticated;

-- ─── Existing customers: replace typed-in capital with the wallet balance ───
WITH actual AS (
  SELECT s.id, COALESCE(w.balance, 0) AS balance
  FROM invest.user_risk_settings s
  LEFT JOIN invest.wallets w
    ON w.user_id = s.user_id AND w.currency = 'USD' AND NOT w.is_platform AND NOT w.is_revenue
  WHERE NOT s.is_master_account
)
UPDATE invest.user_risk_settings s
SET portfolio_capital = a.balance, high_water_mark_equity = a.balance, daily_starting_equity = a.balance
FROM actual a
WHERE s.id = a.id AND s.portfolio_capital <> a.balance;
