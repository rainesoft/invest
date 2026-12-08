-- RaineInvest schema for a Supabase project shared with other apps.
-- Everything lives in schema "invest". Generated from supabase/migrations/* (replayed in order).
-- Shared objects are prefixed: trigger invest_on_auth_user_created, vault secrets invest_*, cron jobs invest-*.
-- Re-runnable only on a database where schema "invest" does not exist yet.

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;
CREATE SCHEMA invest;
COMMENT ON SCHEMA invest IS 'RaineInvest (rainesoft/invest)';
SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;
CREATE TYPE invest.retry_request_type AS ENUM (
    'ORDER_CREATE',
    'POSITION_MODIFY',
    'POSITION_CLOSE'
);
CREATE TYPE invest.retry_status AS ENUM (
    'PENDING',
    'SUCCESS',
    'DEAD_LETTER'
);
CREATE FUNCTION invest.admin_approve_deposit(p_request_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
  v_req record;
  v_txn_id uuid;
  v_admin boolean;
BEGIN
  -- Verify caller is admin
  SELECT is_admin INTO v_admin FROM invest.users WHERE id = auth.uid();
  IF v_admin IS NULL OR v_admin = false THEN
    RAISE EXCEPTION 'Unauthorized: Caller is not an admin';
  END IF;
  -- Verify the request exists and is pending
  SELECT * INTO v_req FROM invest.deposit_requests WHERE id = p_request_id AND status = 'PENDING_CLEARANCE' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Deposit request not found or not in PENDING_CLEARANCE status';
  END IF;
  -- Create Ledger Transaction
  INSERT INTO invest.ledger_transactions (reference_code, description, type) 
  VALUES ('DEP-' || v_req.id, 'Deposit Cleared', 'DEPOSIT')
  RETURNING id INTO v_txn_id;
  -- Credit User Wallet (Available Balance)
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (v_txn_id, v_req.wallet_id, v_req.amount);
  -- Update Wallet Balances
  -- Available balance increases. Ledger balance remains the same because it was increased when PENDING_CLEARANCE.
  UPDATE invest.wallets 
  SET balance = balance + v_req.amount,
      watermark_principal = watermark_principal + v_req.amount
  WHERE id = v_req.wallet_id;
  -- Mark the request as CLEARED
  UPDATE invest.deposit_requests SET status = 'CLEARED' WHERE id = v_req.id;
  RETURN true;
END;
$$;
CREATE FUNCTION invest.allocate_virtual_pnl() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
  v_user_wallet_id uuid;
  v_platform_wallet_id uuid;
  v_txn_id uuid;
  v_description text;
BEGIN
  -- We only allocate when the status changes to WON or LOST
  IF NEW.status IN ('WON', 'LOST') AND OLD.status NOT IN ('WON', 'LOST') THEN
    -- Assuming RaineInvest trading pool operates in USD
    SELECT id INTO v_user_wallet_id FROM invest.wallets 
    WHERE user_id = NEW.user_id AND currency = 'USD' AND is_platform = false;
    SELECT id INTO v_platform_wallet_id FROM invest.wallets 
    WHERE currency = 'USD' AND is_platform = true;
    IF v_user_wallet_id IS NOT NULL AND v_platform_wallet_id IS NOT NULL AND COALESCE(NEW.profit_usd, 0) != 0 THEN
      -- Create Ledger Transaction
      IF NEW.profit_usd > 0 THEN
        v_description := 'Virtual Trading Profit: ' || NEW.symbol;
      ELSE
        v_description := 'Virtual Trading Loss: ' || NEW.symbol;
      END IF;
      INSERT INTO invest.ledger_transactions (reference_code, description, type) 
      VALUES ('TRADE-' || NEW.id, v_description, 'TRADE_PNL')
      RETURNING id INTO v_txn_id;
      -- Double Entry Logging
      -- Debit/Credit Platform Escrow Wallet
      INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount)
      VALUES (v_txn_id, v_platform_wallet_id, -NEW.profit_usd);
      UPDATE invest.wallets 
      SET balance = GREATEST(0, balance - NEW.profit_usd)
      WHERE id = v_platform_wallet_id;
      -- Debit/Credit User Wallet
      INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount)
      VALUES (v_txn_id, v_user_wallet_id, NEW.profit_usd);
      UPDATE invest.wallets 
      SET balance = GREATEST(0, balance + NEW.profit_usd)
      WHERE id = v_user_wallet_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE FUNCTION invest.check_cron_failures() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
  failures jsonb;
BEGIN
  SELECT jsonb_agg(
    jsonb_build_object(
      'jobname', j.jobname,
      'runid', r.runid,
      'start_time', r.start_time,
      'return_message', r.return_message
    )
  ) INTO failures
  FROM cron.job_run_details r
  JOIN cron.job j ON r.jobid = j.jobid
  WHERE r.status = 'failed' AND j.jobname LIKE 'invest-%'
    AND r.start_time >= now() - interval '1 hour';
  RETURN COALESCE(failures, '[]'::jsonb);
END;
$$;
CREATE FUNCTION invest.check_vault_secrets_health() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'invest', 'vault'
    AS $$
DECLARE
  has_webhook_secret boolean;
  has_service_role_key boolean;
BEGIN
  SELECT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' AND decrypted_secret IS NOT NULL) INTO has_webhook_secret;
  SELECT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE name = 'invest_service_role_key' AND decrypted_secret IS NOT NULL) INTO has_service_role_key;
  IF NOT has_webhook_secret THEN
    RETURN jsonb_build_object('is_desynced', true, 'message', 'Missing invest_webhook_secret in vault.decrypted_secrets');
  ELSIF NOT has_service_role_key THEN
    RETURN jsonb_build_object('is_desynced', true, 'message', 'Missing invest_service_role_key in vault.decrypted_secrets');
  ELSE
    RETURN jsonb_build_object('is_desynced', false, 'message', 'Vault secrets synchronized and healthy');
  END IF;
END;
$$;
CREATE FUNCTION invest.get_total_assets(asset_type text) RETURNS numeric
    LANGUAGE sql SECURITY DEFINER
    AS $$
  SELECT COALESCE(sum(balance), 0) FROM invest.treasury_accounts WHERE account_type = asset_type;
$$;
CREATE FUNCTION invest.get_total_customer_liability() RETURNS numeric
    LANGUAGE sql SECURITY DEFINER
    AS $$
  SELECT COALESCE(sum(balance), 0) FROM invest.wallets WHERE is_platform = false;
$$;
CREATE FUNCTION invest.handle_admin_creation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
BEGIN
  IF false THEN
    -- Insert risk settings with admin = true
    INSERT INTO invest.user_risk_settings (user_id, is_admin)
    VALUES (NEW.id, true)
    ON CONFLICT (user_id) DO UPDATE SET is_admin = true;
  END IF;
  RETURN NEW;
END;
$$;
CREATE FUNCTION invest.handle_new_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'invest'
    AS $$
BEGIN
  IF coalesce(new.raw_user_meta_data->>'app', '') = 'raineinvest' THEN
    INSERT INTO invest.users (id, email, is_admin)
    VALUES (new.id, new.email, false)
    ON CONFLICT (id) DO NOTHING;
  END IF;
  RETURN new;
END;
$$;
CREATE FUNCTION invest.handle_new_user_subscription() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
begin
  insert into invest.user_subscriptions (user_id)
  values (new.id);
  return new;
end;
$$;
CREATE FUNCTION invest.handle_rejected_signal() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  secret_val text;
  service_key text;
BEGIN
  IF NEW.status = 'REJECTED' AND OLD.status != 'REJECTED' THEN
    SELECT decrypted_secret INTO secret_val FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' LIMIT 1;
    SELECT decrypted_secret INTO service_key FROM vault.decrypted_secrets WHERE name = 'invest_service_role_key' LIMIT 1;
    PERFORM net.http_post(
      url:='https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-trade',
      headers:=jsonb_build_object(
        'Content-Type', 'application/json',
        'x-webhook-secret', COALESCE(secret_val, 'REDACTED_FALLBACK_SECRET'),
        'Authorization', 'Bearer ' || COALESCE(service_key, '')
      ),
      body:=jsonb_build_object(
        'type', 'UPDATE',
        'table', 'trade_opportunities',
        'record', row_to_json(NEW),
        'old_record', row_to_json(OLD)
      )
    );
  END IF;
  RETURN NEW;
END;
$$;
CREATE FUNCTION invest.process_transfer(sender_wallet_id uuid, receiver_wallet_id uuid, transfer_amount numeric, txn_reference text, txn_description text, txn_type text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
  new_txn_id uuid;
BEGIN
  -- Create the transaction record
  INSERT INTO invest.ledger_transactions (reference_code, description, type) 
  VALUES (txn_reference, txn_description, txn_type)
  RETURNING id INTO new_txn_id;
  -- Debit the sender
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (new_txn_id, sender_wallet_id, -transfer_amount);
  UPDATE invest.wallets 
  SET balance = balance - transfer_amount 
  WHERE id = sender_wallet_id;
  -- Credit the receiver
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (new_txn_id, receiver_wallet_id, transfer_amount);
  UPDATE invest.wallets 
  SET balance = balance + transfer_amount 
  WHERE id = receiver_wallet_id;
  -- If it's a deposit, increase the receiver's High-Water Mark
  IF txn_type = 'DEPOSIT' THEN
    UPDATE invest.wallets
    SET watermark_principal = watermark_principal + transfer_amount
    WHERE id = receiver_wallet_id AND is_platform = false AND is_revenue = false;
  END IF;
  RETURN true;
END;
$$;
CREATE FUNCTION invest.request_withdrawal(p_user_id uuid, p_wallet_id uuid, p_amount numeric, p_currency text, p_reference text, p_destination jsonb) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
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
  -- 1. Find the platform clearing wallet and revenue wallet
  SELECT id INTO v_platform_wallet_id FROM invest.wallets WHERE is_platform = true AND currency = p_currency;
  SELECT id INTO v_revenue_wallet_id FROM invest.wallets WHERE is_revenue = true AND currency = p_currency;
  IF v_platform_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Platform wallet for currency % not found', p_currency;
  END IF;
  IF v_revenue_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Revenue wallet for currency % not found', p_currency;
  END IF;
  -- 2. Fetch User Wallet & Subscription
  SELECT * INTO v_user_wallet FROM invest.wallets WHERE id = p_wallet_id AND user_id = p_user_id;
  IF v_user_wallet.id IS NULL THEN
    RAISE EXCEPTION 'User wallet not found';
  END IF;
  -- Calculate 30-day locked balance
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
  -- Calculate next processing date (1st or 15th)
  IF EXTRACT(DAY FROM CURRENT_DATE) <= 15 THEN
    -- If today is 1st to 15th, schedule for the 15th of current month at noon UTC
    v_scheduled_for := DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '14 days 12 hours';
  ELSE
    -- If today is after 15th, schedule for the 1st of next month at noon UTC
    v_scheduled_for := DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month 12 hours';
  END IF;
  -- 3. High-Water Mark Profit Calculation
  v_profit := GREATEST(0, v_user_wallet.balance - v_user_wallet.watermark_principal);
  v_amount_profit := LEAST(p_amount, v_profit);
  v_amount_principal := p_amount - v_amount_profit;
  -- If the user is on the free tier, we take 20% of the withdrawn profit (Updated from 30%)
  IF COALESCE(v_plan_tier, 'free') = 'free' THEN
    v_fee_amount := v_amount_profit * 0.20;
  END IF;
  v_net_to_user := p_amount - v_fee_amount;
  -- 4. Adjust the Watermark if principal is being withdrawn
  IF v_amount_principal > 0 THEN
    UPDATE invest.wallets 
    SET watermark_principal = GREATEST(0, watermark_principal - v_amount_principal)
    WHERE id = p_wallet_id;
  END IF;
  -- 5. Execute Internal Transfers
  -- Debit user the full gross amount
  UPDATE invest.wallets SET balance = balance - p_amount WHERE id = p_wallet_id;
  -- Credit platform escrow with the net amount
  UPDATE invest.wallets SET balance = balance + v_net_to_user WHERE id = v_platform_wallet_id;
  -- Credit revenue wallet with the fee
  IF v_fee_amount > 0 THEN
    UPDATE invest.wallets SET balance = balance + v_fee_amount WHERE id = v_revenue_wallet_id;
  END IF;
  -- 6. Record Ledger Entries
  INSERT INTO invest.ledger_transactions (reference_code, description, type) 
  VALUES (p_reference, 'Withdrawal Escrow & Performance Fee', 'WITHDRAWAL')
  RETURNING id INTO v_txn_id;
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, p_wallet_id, -p_amount);
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_platform_wallet_id, v_net_to_user);
  IF v_fee_amount > 0 THEN
    INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_revenue_wallet_id, v_fee_amount);
  END IF;
  -- 7. Create Withdrawal Request
  INSERT INTO invest.withdrawal_requests (user_id, wallet_id, amount, performance_fee, principal_withdrawn, currency, reference_code, destination_details, status, scheduled_for)
  VALUES (p_user_id, p_wallet_id, v_net_to_user, v_fee_amount, v_amount_principal, p_currency, p_reference, p_destination, 'SCHEDULED', v_scheduled_for)
  RETURNING id INTO v_withdrawal_id;
  RETURN v_withdrawal_id;
END;
$$;
CREATE FUNCTION invest.reset_daily_drawdown() RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    UPDATE invest.user_risk_settings
    SET daily_starting_equity = portfolio_capital;
END;
$$;
CREATE FUNCTION invest.reverse_withdrawal(p_reference text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
  v_req record;
  v_platform_wallet_id uuid;
  v_revenue_wallet_id uuid;
  v_txn_id uuid;
BEGIN
  SELECT * INTO v_req FROM invest.withdrawal_requests WHERE reference_code = p_reference;
  IF v_req.id IS NULL THEN
    RAISE EXCEPTION 'Withdrawal request not found';
  END IF;
  IF v_req.status != 'PENDING' AND v_req.status != 'PROCESSING' THEN
    RAISE EXCEPTION 'Withdrawal request is not pending';
  END IF;
  SELECT id INTO v_platform_wallet_id FROM invest.wallets WHERE is_platform = true AND currency = v_req.currency;
  SELECT id INTO v_revenue_wallet_id FROM invest.wallets WHERE is_revenue = true AND currency = v_req.currency;
  -- Debit platform (net amount)
  UPDATE invest.wallets SET balance = balance - v_req.amount WHERE id = v_platform_wallet_id;
  -- Debit revenue (fee amount)
  IF COALESCE(v_req.performance_fee, 0) > 0 THEN
    UPDATE invest.wallets SET balance = balance - v_req.performance_fee WHERE id = v_revenue_wallet_id;
  END IF;
  -- Credit user (gross amount)
  UPDATE invest.wallets SET balance = balance + v_req.amount + COALESCE(v_req.performance_fee, 0) WHERE id = v_req.wallet_id;
  -- Restore the watermark if principal was withdrawn
  IF COALESCE(v_req.principal_withdrawn, 0) > 0 THEN
    UPDATE invest.wallets SET watermark_principal = watermark_principal + v_req.principal_withdrawn WHERE id = v_req.wallet_id;
  END IF;
  INSERT INTO invest.ledger_transactions (reference_code, description, type) 
  VALUES (p_reference || '-REV', 'Withdrawal Reversal', 'WITHDRAWAL_REFUND')
  RETURNING id INTO v_txn_id;
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_platform_wallet_id, -v_req.amount);
  IF COALESCE(v_req.performance_fee, 0) > 0 THEN
    INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_revenue_wallet_id, -v_req.performance_fee);
  END IF;
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_req.wallet_id, v_req.amount + COALESCE(v_req.performance_fee, 0));
  UPDATE invest.withdrawal_requests SET status = 'FAILED' WHERE id = v_req.id;
  RETURN true;
END;
$$;
CREATE FUNCTION invest.trigger_auto_eject() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  webhook_url text;
  payload jsonb;
  request_id bigint;
  secret_val text;
begin
  webhook_url := current_setting('app.settings.edge_functions_base_url', true);
  if webhook_url is null then
    webhook_url := 'http://kong:8000/functions/v1';
  end if;
  payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', row_to_json(NEW),
    'old_record', row_to_json(OLD)
  );
  SELECT decrypted_secret INTO secret_val FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' LIMIT 1;
  select net.http_post(
    url := webhook_url || '/agent-kill-switch',
    body := payload,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret_val)
  ) into request_id;
  return NEW;
end;
$$;
CREATE FUNCTION invest.trigger_email_onboarding() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  webhook_url text := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1';
  payload jsonb;
  request_id bigint;
begin
  payload := jsonb_build_object(
    'type', 'INSERT',
    'table', 'users',
    'schema', 'auth',
    'record', jsonb_build_object('id', NEW.id, 'email', NEW.email)
  );
  select net.http_post(
    url := webhook_url || '/email-campaigns',
    body := payload,
    headers := '{"Content-Type": "application/json"}'::jsonb,
    timeout_milliseconds := 10000
  ) into request_id;
  return NEW;
end;
$$;
CREATE FUNCTION invest.trigger_telegram_broadcast() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  webhook_url text := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1';
  payload jsonb;
  request_id bigint;
  secret_val text;
  service_key text;
begin
  SELECT decrypted_secret INTO secret_val FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' LIMIT 1;
  SELECT decrypted_secret INTO service_key FROM vault.decrypted_secrets WHERE name = 'invest_service_role_key' LIMIT 1;
  payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', row_to_json(NEW),
    'old_record', row_to_json(OLD)
  );
  select net.http_post(
    url := webhook_url || '/telegram-broadcast',
    body := payload,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', COALESCE(secret_val, 'REDACTED_FALLBACK_SECRET'),
      'Authorization', 'Bearer ' || COALESCE(service_key, '')
    )
  ) into request_id;
  return NEW;
end;
$$;
CREATE FUNCTION invest.trigger_trade_execution() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  request_id bigint;
  payload jsonb;
  webhook_url text;
  secret_val text;
begin
  webhook_url := current_setting('app.supabase_url', true);
  secret_val := current_setting('app.webhook_secret', true);
  if webhook_url is null or secret_val is null then
    return NEW;
  end if;
  payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', row_to_json(NEW),
    'old_record', row_to_json(OLD)
  );
  select net.http_post(
    url := webhook_url || '/functions/v1/agent-trade',
    body := payload,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-webhook-secret', secret_val)
  ) into request_id;
  return NEW;
end;
$$;
CREATE FUNCTION invest.trigger_trade_executor() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
declare
  webhook_url text := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1';
  payload jsonb;
  request_id bigint;
  secret_val text;
  service_key text;
begin
  payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', row_to_json(NEW),
    'old_record', row_to_json(OLD)
  );
  SELECT decrypted_secret INTO secret_val FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' LIMIT 1;
  SELECT decrypted_secret INTO service_key FROM vault.decrypted_secrets WHERE name = 'invest_service_role_key' LIMIT 1;
  select net.http_post(
    url := webhook_url || '/agent-trade',
    body := payload,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', COALESCE(secret_val, 'REDACTED_FALLBACK_SECRET'),
      'Authorization', 'Bearer ' || COALESCE(service_key, '')
    )
  ) into request_id;
  return NEW;
end;
$$;
CREATE FUNCTION invest.update_treasury_balance(p_account_id uuid, p_new_balance numeric) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
BEGIN
  UPDATE invest.treasury_accounts
  SET balance = p_new_balance,
      last_synced_at = now()
  WHERE id = p_account_id;
  RETURN true;
END;
$$;
CREATE FUNCTION invest.update_wallet_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;
