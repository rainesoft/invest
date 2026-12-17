-- Execution safety, privileges and indexes found in the code review.
-- Touches only schema "invest". Safe to run more than once.

-- ─── 1. Signal triggers: fire only on the status changes they are for ───
-- Before: on_signal_execute fired on EVERY insert/update (outcome syncs, summary
-- edits, its own REJECTED writes) and a REJECTED update fired two auto-ejects.

-- No literal fallback secret: if the vault secret is missing, skip the call.
CREATE OR REPLACE FUNCTION invest.trigger_trade_executor() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, extensions, pg_temp AS $$
DECLARE
  secret_val text;
  service_key text;
BEGIN
  SELECT decrypted_secret INTO secret_val FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' LIMIT 1;
  SELECT decrypted_secret INTO service_key FROM vault.decrypted_secrets WHERE name = 'invest_service_role_key' LIMIT 1;
  IF secret_val IS NULL OR service_key IS NULL THEN
    RAISE WARNING 'invest.trigger_trade_executor: vault secret missing, agent-trade not called';
    RETURN NEW;
  END IF;
  PERFORM net.http_post(
    url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-trade',
    body := jsonb_build_object(
      'type', TG_OP, 'table', TG_TABLE_NAME, 'schema', TG_TABLE_SCHEMA,
      'record', row_to_json(NEW), 'old_record', row_to_json(OLD)
    ),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', secret_val,
      'Authorization', 'Bearer ' || service_key
    )
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION invest.handle_rejected_signal() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, extensions, pg_temp AS $$
DECLARE
  secret_val text;
  service_key text;
BEGIN
  SELECT decrypted_secret INTO secret_val FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' LIMIT 1;
  SELECT decrypted_secret INTO service_key FROM vault.decrypted_secrets WHERE name = 'invest_service_role_key' LIMIT 1;
  IF secret_val IS NULL OR service_key IS NULL THEN
    RAISE WARNING 'invest.handle_rejected_signal: vault secret missing, agent-trade not called';
    RETURN NEW;
  END IF;
  PERFORM net.http_post(
    url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-trade',
    body := jsonb_build_object(
      'type', 'UPDATE', 'table', 'trade_opportunities',
      'record', row_to_json(NEW), 'old_record', row_to_json(OLD)
    ),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', secret_val,
      'Authorization', 'Bearer ' || service_key
    )
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION invest.trigger_telegram_broadcast() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, extensions, pg_temp AS $$
DECLARE
  secret_val text;
  service_key text;
BEGIN
  SELECT decrypted_secret INTO secret_val FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' LIMIT 1;
  SELECT decrypted_secret INTO service_key FROM vault.decrypted_secrets WHERE name = 'invest_service_role_key' LIMIT 1;
  IF secret_val IS NULL OR service_key IS NULL THEN
    RAISE WARNING 'invest.trigger_telegram_broadcast: vault secret missing, telegram-broadcast not called';
    RETURN NEW;
  END IF;
  PERFORM net.http_post(
    url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/telegram-broadcast',
    body := jsonb_build_object(
      'type', TG_OP, 'table', TG_TABLE_NAME, 'schema', TG_TABLE_SCHEMA,
      'record', row_to_json(NEW), 'old_record', row_to_json(OLD)
    ),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', secret_val,
      'Authorization', 'Bearer ' || service_key
    )
  );
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION invest.trigger_trade_executor(), invest.handle_rejected_signal(),
  invest.trigger_telegram_broadcast() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_signal_execute ON invest.trade_opportunities;
DROP TRIGGER IF EXISTS on_signal_execute_ins ON invest.trade_opportunities;
DROP TRIGGER IF EXISTS on_signal_execute_upd ON invest.trade_opportunities;
DROP TRIGGER IF EXISTS on_signal_rejected ON invest.trade_opportunities;

CREATE TRIGGER on_signal_execute_ins AFTER INSERT ON invest.trade_opportunities
  FOR EACH ROW WHEN (NEW.status = 'APPROVED')
  EXECUTE FUNCTION invest.trigger_trade_executor();
CREATE TRIGGER on_signal_execute_upd AFTER UPDATE OF status ON invest.trade_opportunities
  FOR EACH ROW WHEN (NEW.status = 'APPROVED' AND OLD.status IS DISTINCT FROM 'APPROVED')
  EXECUTE FUNCTION invest.trigger_trade_executor();
CREATE TRIGGER on_signal_rejected AFTER UPDATE OF status ON invest.trade_opportunities
  FOR EACH ROW WHEN (NEW.status = 'REJECTED' AND OLD.status IS DISTINCT FROM 'REJECTED')
  EXECUTE FUNCTION invest.handle_rejected_signal();

-- ─── 2. One execution per signal ───
-- agent-trade claims a signal by setting this column where it is still NULL;
-- a second webhook or a concurrent run finds it already claimed and stops.
ALTER TABLE invest.trade_opportunities ADD COLUMN IF NOT EXISTS execution_claimed_at timestamptz;

-- At most one live leg of each type per user per signal, whatever calls agent-trade.
CREATE UNIQUE INDEX IF NOT EXISTS user_trades_one_live_leg_idx
  ON invest.user_trades (user_id, opportunity_id, trade_type)
  WHERE status NOT IN ('FAILED', 'REJECTED', 'CANCELLED', 'CLOSED', 'WON', 'LOST', 'EXPIRED');

-- ─── 3. Withdrawals: lock the wallet row so two requests can't both pass ───
-- Same body as before, except SELECT ... FOR UPDATE on the user wallet.
CREATE OR REPLACE FUNCTION invest.request_withdrawal(p_user_id uuid, p_wallet_id uuid, p_amount numeric, p_currency text, p_reference text, p_destination jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'invest', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_platform_wallet_id uuid;
  v_revenue_wallet_id uuid;
  v_user_wallet record;
  v_plan_tier text;
  v_withdrawal_id uuid;
  v_txn_id uuid;
  v_profit numeric;
  v_amount_profit numeric;
  v_amount_principal numeric;
  v_fee_amount numeric := 0;
  v_net_to_user numeric;
  v_locked_balance numeric := 0;
  v_unlocked_balance numeric := 0;
  v_scheduled_for timestamp with time zone;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be greater than 0';
  END IF;
  SELECT id INTO v_platform_wallet_id FROM invest.wallets WHERE is_platform = true AND currency = p_currency;
  SELECT id INTO v_revenue_wallet_id FROM invest.wallets WHERE is_revenue = true AND currency = p_currency;
  IF v_platform_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Platform wallet for currency % not found', p_currency;
  END IF;
  IF v_revenue_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Revenue wallet for currency % not found', p_currency;
  END IF;
  -- Lock the user's wallet for the rest of the transaction.
  SELECT * INTO v_user_wallet FROM invest.wallets
    WHERE id = p_wallet_id AND user_id = p_user_id
    FOR UPDATE;
  IF v_user_wallet.id IS NULL THEN
    RAISE EXCEPTION 'User wallet not found';
  END IF;
  IF v_user_wallet.currency IS DISTINCT FROM p_currency THEN
    RAISE EXCEPTION 'Wallet currency % does not match requested currency %', v_user_wallet.currency, p_currency;
  END IF;
  SELECT COALESCE(SUM(amount), 0) INTO v_locked_balance
  FROM invest.deposit_requests
  WHERE user_id = p_user_id
    AND wallet_id = p_wallet_id
    AND status IN ('DEPOSITED', 'CLEARED')
    AND created_at >= NOW() - INTERVAL '30 days';
  v_unlocked_balance := GREATEST(0, v_user_wallet.balance - v_locked_balance);
  IF p_amount > v_unlocked_balance THEN
    RAISE EXCEPTION 'Insufficient unlocked funds. You have a locked balance of % % which cannot be withdrawn yet.', v_locked_balance, p_currency;
  END IF;
  SELECT plan_tier INTO v_plan_tier FROM invest.user_subscriptions WHERE user_id = p_user_id;
  IF EXTRACT(DAY FROM CURRENT_DATE) <= 15 THEN
    v_scheduled_for := DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '14 days 12 hours';
  ELSE
    v_scheduled_for := DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month 12 hours';
  END IF;
  v_profit := GREATEST(0, v_user_wallet.balance - v_user_wallet.watermark_principal);
  v_amount_profit := LEAST(p_amount, v_profit);
  v_amount_principal := p_amount - v_amount_profit;
  IF COALESCE(v_plan_tier, 'free') = 'free' THEN
    v_fee_amount := v_amount_profit * 0.20;
  END IF;
  v_net_to_user := p_amount - v_fee_amount;
  IF v_amount_principal > 0 THEN
    UPDATE invest.wallets
    SET watermark_principal = GREATEST(0, watermark_principal - v_amount_principal)
    WHERE id = p_wallet_id;
  END IF;
  UPDATE invest.wallets SET balance = balance - p_amount WHERE id = p_wallet_id;
  UPDATE invest.wallets SET balance = balance + v_net_to_user WHERE id = v_platform_wallet_id;
  IF v_fee_amount > 0 THEN
    UPDATE invest.wallets SET balance = balance + v_fee_amount WHERE id = v_revenue_wallet_id;
  END IF;
  INSERT INTO invest.ledger_transactions (reference_code, description, type)
  VALUES (p_reference, 'Withdrawal Escrow & Performance Fee', 'WITHDRAWAL')
  RETURNING id INTO v_txn_id;
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, p_wallet_id, -p_amount);
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_platform_wallet_id, v_net_to_user);
  IF v_fee_amount > 0 THEN
    INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_revenue_wallet_id, v_fee_amount);
  END IF;
  INSERT INTO invest.withdrawal_requests (user_id, wallet_id, amount, performance_fee, principal_withdrawn, currency, reference_code, destination_details, status, scheduled_for)
  VALUES (p_user_id, p_wallet_id, v_net_to_user, v_fee_amount, v_amount_principal, p_currency, p_reference, p_destination, 'SCHEDULED', v_scheduled_for)
  RETURNING id INTO v_withdrawal_id;
  RETURN v_withdrawal_id;
END;
$function$;
REVOKE EXECUTE ON FUNCTION invest.request_withdrawal(uuid, uuid, numeric, text, text, jsonb) FROM PUBLIC, anon, authenticated;

-- ─── 4. user_risk_settings: users can't move their drawdown reference or ───
-- set a Telegram chat id without the /start link proof. The web app writes
-- these two columns with the service role (api/settings).
REVOKE INSERT (high_water_mark_equity, telegram_chat_id),
       UPDATE (high_water_mark_equity, telegram_chat_id)
  ON invest.user_risk_settings FROM authenticated;
CREATE UNIQUE INDEX IF NOT EXISTS user_risk_settings_telegram_link_token_idx
  ON invest.user_risk_settings (telegram_link_token) WHERE telegram_link_token IS NOT NULL;

-- ─── 5. Every RaineInvest user gets a subscription row (Paystack updates it) ───
CREATE OR REPLACE FUNCTION invest.handle_new_user_subscription() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
BEGIN
  INSERT INTO invest.user_subscriptions (user_id) VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION invest.handle_new_user_subscription() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS create_user_subscription ON invest.users;
CREATE TRIGGER create_user_subscription AFTER INSERT ON invest.users
  FOR EACH ROW EXECUTE FUNCTION invest.handle_new_user_subscription();
INSERT INTO invest.user_subscriptions (user_id)
  SELECT u.id FROM invest.users u
  ON CONFLICT (user_id) DO NOTHING;

-- ─── 6. Table privileges: no TRUNCATE/TRIGGER/REFERENCES for API roles, ───
-- and future tables are not automatically open to anon/authenticated.
REVOKE TRUNCATE, TRIGGER, REFERENCES ON ALL TABLES IN SCHEMA invest FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA invest REVOKE ALL ON TABLES FROM anon, authenticated;

-- ─── 7. Indexes for the busiest queries and RLS subqueries ───
CREATE INDEX IF NOT EXISTS trade_opportunities_status_created_idx ON invest.trade_opportunities (status, created_at DESC);
CREATE INDEX IF NOT EXISTS trade_opportunities_symbol_side_created_idx ON invest.trade_opportunities (symbol, side, created_at DESC);
CREATE INDEX IF NOT EXISTS user_trades_opportunity_idx ON invest.user_trades (opportunity_id);
CREATE INDEX IF NOT EXISTS user_trades_user_status_idx ON invest.user_trades (user_id, status);
CREATE INDEX IF NOT EXISTS user_trades_meta_api_order_idx ON invest.user_trades (meta_api_order_id) WHERE meta_api_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ledger_entries_wallet_idx ON invest.ledger_entries (wallet_id);
CREATE INDEX IF NOT EXISTS ledger_entries_transaction_idx ON invest.ledger_entries (transaction_id);
CREATE INDEX IF NOT EXISTS deposit_requests_user_idx ON invest.deposit_requests (user_id);
CREATE INDEX IF NOT EXISTS withdrawal_requests_user_idx ON invest.withdrawal_requests (user_id);
CREATE INDEX IF NOT EXISTS withdrawal_requests_status_scheduled_idx ON invest.withdrawal_requests (status, scheduled_for);
CREATE INDEX IF NOT EXISTS agent_verdicts_opportunity_idx ON invest.agent_verdicts (opportunity_id);
