-- ============================================================================
-- Migration: Security hardening for money movement, admin rights and webhooks
-- ============================================================================
-- 1. Admin helper + RLS on public.users (previously no RLS: any user could set is_admin)
-- 2. Block self-escalation through user_risk_settings privileged columns
-- 3. Tighten client INSERT policies on deposit/withdrawal requests + amount checks
-- 4. Money RPCs: positive-amount guards, row locks, service_role-only EXECUTE
-- 5. New atomic RPCs: clear_deposit, confirm_deposit_payment, process_due_withdrawal,
--    activate_subscription_checkout, redeem_coupon, claim_subscription_for_billing,
--    apply_trade_close_pnl
-- 6. Database webhook triggers: no hardcoded fallback secret, consistent auth headers
-- 7. Remove hardcoded admin-by-email bootstrap
-- 8. Drop permissive USING (true) policies, pin search_path on SECURITY DEFINER functions
-- 9. Indexes on hot / foreign-key columns
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1. Admin helper and RLS on public.users
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_admin(p_user_id uuid DEFAULT auth.uid())
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- Callers other than service_role may only ask about themselves.
  SELECT COALESCE((
    SELECT u.is_admin
    FROM public.users u
    WHERE u.id = p_user_id
      AND (p_user_id = auth.uid() OR COALESCE(auth.role(), '') = 'service_role')
  ), false);
$$;

REVOKE ALL ON FUNCTION public.is_admin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin(uuid) TO authenticated, service_role;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.users FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.users FROM authenticated;
GRANT SELECT ON TABLE public.users TO authenticated;
GRANT ALL ON TABLE public.users TO service_role;

DROP POLICY IF EXISTS "Users can view own row or admins all" ON public.users;
CREATE POLICY "Users can view own row or admins all" ON public.users
  FOR SELECT TO authenticated
  USING (id = auth.uid() OR public.is_admin());


-- ----------------------------------------------------------------------------
-- 2. user_risk_settings: users manage their own row but cannot touch privileged columns
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_user_risk_settings()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- Compared via jsonb so columns dropped in later migrations do not break the trigger.
  v_privileged text[] := ARRAY['user_id', 'is_admin', 'is_master_account', 'meta_api_token',
                               'meta_api_account_id', 'vps_last_heartbeat'];
  v_new jsonb := to_jsonb(NEW);
  v_old jsonb;
  v_col text;
BEGIN
  -- Only end-user API roles are restricted; service_role, postgres and cron are trusted.
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF COALESCE((v_new->>'is_admin')::boolean, false)
       OR COALESCE((v_new->>'is_master_account')::boolean, false)
       OR v_new->>'meta_api_token' IS NOT NULL
       OR v_new->>'meta_api_account_id' IS NOT NULL
       OR v_new->>'vps_last_heartbeat' IS NOT NULL
       OR v_new->>'telegram_chat_id' IS NOT NULL
       OR COALESCE((v_new->>'high_water_mark_equity')::numeric, 0) <> 0 THEN
      RAISE EXCEPTION 'Not allowed to set privileged risk settings columns' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  v_old := to_jsonb(OLD);
  FOREACH v_col IN ARRAY v_privileged LOOP
    IF v_new->v_col IS DISTINCT FROM v_old->v_col THEN
      RAISE EXCEPTION 'Not allowed to change %', v_col USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- The high-water mark is engine-maintained; users may only reset it to 0 (drawdown breaker reset).
  IF v_new->'high_water_mark_equity' IS DISTINCT FROM v_old->'high_water_mark_equity'
     AND COALESCE((v_new->>'high_water_mark_equity')::numeric, 0) <> 0 THEN
    RAISE EXCEPTION 'Not allowed to change high_water_mark_equity except to reset it' USING ERRCODE = '42501';
  END IF;

  -- Users may disconnect Telegram (set NULL) but only the bot webhook may link a chat.
  IF v_new->'telegram_chat_id' IS DISTINCT FROM v_old->'telegram_chat_id'
     AND v_new->>'telegram_chat_id' IS NOT NULL THEN
    RAISE EXCEPTION 'Not allowed to change telegram_chat_id' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_user_risk_settings ON public.user_risk_settings;
CREATE TRIGGER protect_user_risk_settings
  BEFORE INSERT OR UPDATE ON public.user_risk_settings
  FOR EACH ROW EXECUTE FUNCTION public.protect_user_risk_settings();

REVOKE ALL ON TABLE public.user_risk_settings FROM anon;


-- ----------------------------------------------------------------------------
-- 3. Deposit / withdrawal request policies and constraints
-- ----------------------------------------------------------------------------
REVOKE ALL ON TABLE public.deposit_requests FROM anon;
REVOKE ALL ON TABLE public.withdrawal_requests FROM anon;

DROP POLICY IF EXISTS "Users can create deposit requests" ON public.deposit_requests;
CREATE POLICY "Users can create deposit requests" ON public.deposit_requests
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND status = 'PENDING_PAYMENT'
    AND amount > 0
    AND wallet_id IN (SELECT w.id FROM public.wallets w WHERE w.user_id = auth.uid())
  );

-- Withdrawals are created exclusively through request_withdrawal() (service_role).
DROP POLICY IF EXISTS "Users can create withdrawal requests" ON public.withdrawal_requests;

DROP POLICY IF EXISTS "Admins can view all withdrawal requests" ON public.withdrawal_requests;
CREATE POLICY "Admins can view all withdrawal requests" ON public.withdrawal_requests
  FOR SELECT TO authenticated
  USING (public.is_admin());

ALTER TABLE public.deposit_requests
  DROP CONSTRAINT IF EXISTS deposit_requests_amount_positive;
ALTER TABLE public.deposit_requests
  ADD CONSTRAINT deposit_requests_amount_positive CHECK (amount > 0) NOT VALID;

ALTER TABLE public.withdrawal_requests
  DROP CONSTRAINT IF EXISTS withdrawal_requests_amounts_valid;
ALTER TABLE public.withdrawal_requests
  ADD CONSTRAINT withdrawal_requests_amounts_valid
  CHECK (amount > 0 AND performance_fee >= 0 AND principal_withdrawn >= 0) NOT VALID;


-- ----------------------------------------------------------------------------
-- 4. Money RPCs
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.process_transfer(
  sender_wallet_id uuid,
  receiver_wallet_id uuid,
  transfer_amount numeric,
  txn_reference text,
  txn_description text,
  txn_type text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  new_txn_id uuid;
BEGIN
  IF transfer_amount IS NULL OR transfer_amount <= 0 THEN
    RAISE EXCEPTION 'Transfer amount must be positive';
  END IF;
  IF sender_wallet_id = receiver_wallet_id THEN
    RAISE EXCEPTION 'Sender and receiver wallets must differ';
  END IF;

  -- Lock both wallets in a stable order to avoid deadlocks.
  PERFORM 1 FROM public.wallets
  WHERE id IN (sender_wallet_id, receiver_wallet_id)
  ORDER BY id
  FOR UPDATE;

  INSERT INTO public.ledger_transactions (reference_code, description, type)
  VALUES (txn_reference, txn_description, txn_type)
  RETURNING id INTO new_txn_id;

  INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (new_txn_id, sender_wallet_id, -transfer_amount);

  UPDATE public.wallets SET balance = balance - transfer_amount WHERE id = sender_wallet_id;

  INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (new_txn_id, receiver_wallet_id, transfer_amount);

  UPDATE public.wallets SET balance = balance + transfer_amount WHERE id = receiver_wallet_id;

  IF txn_type = 'DEPOSIT' THEN
    UPDATE public.wallets
    SET watermark_principal = watermark_principal + transfer_amount
    WHERE id = receiver_wallet_id AND is_platform = false AND is_revenue = false;
  END IF;

  RETURN true;
END;
$$;


CREATE OR REPLACE FUNCTION public.request_withdrawal(
  p_user_id uuid,
  p_wallet_id uuid,
  p_amount numeric,
  p_currency text,
  p_reference text,
  p_destination jsonb
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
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
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Withdrawal amount must be positive';
  END IF;

  -- 1. Find the platform clearing wallet and revenue wallet
  SELECT id INTO v_platform_wallet_id FROM public.wallets WHERE is_platform = true AND currency = p_currency;
  SELECT id INTO v_revenue_wallet_id FROM public.wallets WHERE is_revenue = true AND currency = p_currency;

  IF v_platform_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Platform wallet for currency % not found', p_currency;
  END IF;

  IF v_revenue_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Revenue wallet for currency % not found', p_currency;
  END IF;

  -- 2. Fetch and lock the user wallet so concurrent requests serialize
  SELECT * INTO v_user_wallet
  FROM public.wallets
  WHERE id = p_wallet_id AND user_id = p_user_id
  FOR UPDATE;

  IF v_user_wallet.id IS NULL THEN
    RAISE EXCEPTION 'User wallet not found';
  END IF;

  IF v_user_wallet.currency <> p_currency THEN
    RAISE EXCEPTION 'Wallet currency does not match withdrawal currency';
  END IF;

  -- Calculate 30-day locked balance
  SELECT COALESCE(SUM(amount), 0) INTO v_locked_balance
  FROM public.deposit_requests
  WHERE user_id = p_user_id
    AND wallet_id = p_wallet_id
    AND status IN ('DEPOSITED', 'CLEARED')
    AND created_at >= NOW() - INTERVAL '30 days';

  v_unlocked_balance := GREATEST(0, v_user_wallet.balance - v_locked_balance);

  IF p_amount > v_unlocked_balance THEN
    RAISE EXCEPTION 'Insufficient unlocked funds. You have a locked balance of % % which cannot be withdrawn yet.', v_locked_balance, p_currency;
  END IF;

  SELECT plan_tier INTO v_plan_tier FROM public.user_subscriptions WHERE user_id = p_user_id;

  -- Calculate next processing date (1st or 15th)
  IF EXTRACT(DAY FROM CURRENT_DATE) <= 15 THEN
    v_scheduled_for := DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '14 days 12 hours';
  ELSE
    v_scheduled_for := DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month 12 hours';
  END IF;

  -- 3. High-Water Mark Profit Calculation
  v_profit := GREATEST(0, v_user_wallet.balance - v_user_wallet.watermark_principal);
  v_amount_profit := LEAST(p_amount, v_profit);
  v_amount_principal := p_amount - v_amount_profit;

  -- Free tier pays 20% of the withdrawn profit
  IF COALESCE(v_plan_tier, 'free') = 'free' THEN
    v_fee_amount := v_amount_profit * 0.20;
  END IF;

  v_net_to_user := p_amount - v_fee_amount;

  -- 4. Adjust the Watermark if principal is being withdrawn
  IF v_amount_principal > 0 THEN
    UPDATE public.wallets
    SET watermark_principal = GREATEST(0, watermark_principal - v_amount_principal)
    WHERE id = p_wallet_id;
  END IF;

  -- 5. Execute Internal Transfers
  UPDATE public.wallets SET balance = balance - p_amount WHERE id = p_wallet_id;
  UPDATE public.wallets SET balance = balance + v_net_to_user WHERE id = v_platform_wallet_id;

  IF v_fee_amount > 0 THEN
    UPDATE public.wallets SET balance = balance + v_fee_amount WHERE id = v_revenue_wallet_id;
  END IF;

  -- 6. Record Ledger Entries
  INSERT INTO public.ledger_transactions (reference_code, description, type)
  VALUES (p_reference, 'Withdrawal Escrow & Performance Fee', 'WITHDRAWAL')
  RETURNING id INTO v_txn_id;

  INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, p_wallet_id, -p_amount);
  INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_platform_wallet_id, v_net_to_user);

  IF v_fee_amount > 0 THEN
    INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_revenue_wallet_id, v_fee_amount);
  END IF;

  -- 7. Create Withdrawal Request
  INSERT INTO public.withdrawal_requests (user_id, wallet_id, amount, performance_fee, principal_withdrawn, currency, reference_code, destination_details, status, scheduled_for)
  VALUES (p_user_id, p_wallet_id, v_net_to_user, v_fee_amount, v_amount_principal, p_currency, p_reference, p_destination, 'SCHEDULED', v_scheduled_for)
  RETURNING id INTO v_withdrawal_id;

  RETURN v_withdrawal_id;
END;
$$;


CREATE OR REPLACE FUNCTION public.reverse_withdrawal(p_reference text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_req record;
  v_platform_wallet_id uuid;
  v_revenue_wallet_id uuid;
  v_txn_id uuid;
BEGIN
  SELECT * INTO v_req FROM public.withdrawal_requests WHERE reference_code = p_reference FOR UPDATE;

  IF v_req.id IS NULL THEN
    RAISE EXCEPTION 'Withdrawal request not found';
  END IF;

  IF v_req.status NOT IN ('PENDING', 'SCHEDULED', 'PROCESSING') THEN
    RAISE EXCEPTION 'Withdrawal request is not pending';
  END IF;

  SELECT id INTO v_platform_wallet_id FROM public.wallets WHERE is_platform = true AND currency = v_req.currency;
  SELECT id INTO v_revenue_wallet_id FROM public.wallets WHERE is_revenue = true AND currency = v_req.currency;

  UPDATE public.wallets SET balance = balance - v_req.amount WHERE id = v_platform_wallet_id;

  IF COALESCE(v_req.performance_fee, 0) > 0 THEN
    UPDATE public.wallets SET balance = balance - v_req.performance_fee WHERE id = v_revenue_wallet_id;
  END IF;

  UPDATE public.wallets SET balance = balance + v_req.amount + COALESCE(v_req.performance_fee, 0) WHERE id = v_req.wallet_id;

  IF COALESCE(v_req.principal_withdrawn, 0) > 0 THEN
    UPDATE public.wallets SET watermark_principal = watermark_principal + v_req.principal_withdrawn WHERE id = v_req.wallet_id;
  END IF;

  INSERT INTO public.ledger_transactions (reference_code, description, type)
  VALUES (p_reference || '-REV', 'Withdrawal Reversal', 'WITHDRAWAL_REFUND')
  RETURNING id INTO v_txn_id;

  INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_platform_wallet_id, -v_req.amount);

  IF COALESCE(v_req.performance_fee, 0) > 0 THEN
    INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_revenue_wallet_id, -v_req.performance_fee);
  END IF;

  INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount) VALUES (v_txn_id, v_req.wallet_id, v_req.amount + COALESCE(v_req.performance_fee, 0));

  UPDATE public.withdrawal_requests SET status = 'FAILED', updated_at = now() WHERE id = v_req.id;

  RETURN true;
END;
$$;


-- Clears a deposit that has been paid (PENDING_CLEARANCE) into the user's available balance.
-- Single implementation used by the admin UI (service_role) and agent-treasury.
CREATE OR REPLACE FUNCTION public.clear_deposit(p_request_id uuid, p_actor_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_req record;
  v_txn_id uuid;
BEGIN
  SELECT * INTO v_req
  FROM public.deposit_requests
  WHERE id = p_request_id AND status = 'PENDING_CLEARANCE'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Deposit request not found or not in PENDING_CLEARANCE status';
  END IF;

  IF v_req.amount IS NULL OR v_req.amount <= 0 THEN
    RAISE EXCEPTION 'Deposit request has an invalid amount';
  END IF;

  INSERT INTO public.ledger_transactions (reference_code, description, type)
  VALUES ('DEP-' || v_req.id, 'Deposit Cleared', 'DEPOSIT')
  RETURNING id INTO v_txn_id;

  INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (v_txn_id, v_req.wallet_id, v_req.amount);

  -- Ledger balance was already increased when the payment was confirmed.
  UPDATE public.wallets
  SET balance = balance + v_req.amount,
      watermark_principal = watermark_principal + v_req.amount,
      updated_at = now()
  WHERE id = v_req.wallet_id;

  UPDATE public.deposit_requests SET status = 'CLEARED', updated_at = now() WHERE id = v_req.id;


  RETURN jsonb_build_object(
    'deposit_id', v_req.id,
    'user_id', v_req.user_id,
    'wallet_id', v_req.wallet_id,
    'amount', v_req.amount,
    'currency', v_req.currency
  );
END;
$$;


-- Kept for backwards compatibility with clients that call it with a user JWT.
CREATE OR REPLACE FUNCTION public.admin_approve_deposit(p_request_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF NOT public.is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Unauthorized: Caller is not an admin';
  END IF;

  PERFORM public.clear_deposit(p_request_id, auth.uid());
  RETURN true;
END;
$$;


-- Called by paystack-webhook on charge.success for a DEP- reference.
-- Returns one of: CONFIRMED, ALREADY_PROCESSED, NOT_FOUND, CURRENCY_MISMATCH, AMOUNT_MISMATCH
CREATE OR REPLACE FUNCTION public.confirm_deposit_payment(
  p_reference text,
  p_paid_amount_minor bigint,
  p_currency text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_req record;
BEGIN
  SELECT * INTO v_req FROM public.deposit_requests WHERE reference_code = p_reference FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  IF v_req.status <> 'PENDING_PAYMENT' THEN
    RETURN 'ALREADY_PROCESSED';
  END IF;

  IF upper(COALESCE(p_currency, '')) <> upper(v_req.currency) THEN
    UPDATE public.deposit_requests SET status = 'FAILED', updated_at = now() WHERE id = v_req.id;
    RETURN 'CURRENCY_MISMATCH';
  END IF;

  IF p_paid_amount_minor IS NULL OR p_paid_amount_minor < round(v_req.amount * 100) THEN
    UPDATE public.deposit_requests SET status = 'FAILED', updated_at = now() WHERE id = v_req.id;
    RETURN 'AMOUNT_MISMATCH';
  END IF;

  UPDATE public.deposit_requests SET status = 'PENDING_CLEARANCE', updated_at = now() WHERE id = v_req.id;
  UPDATE public.wallets SET ledger_balance = ledger_balance + v_req.amount, updated_at = now() WHERE id = v_req.wallet_id;

  RETURN 'CONFIRMED';
END;
$$;


-- Claims a due SCHEDULED withdrawal and books the payout out of the platform escrow wallet.
CREATE OR REPLACE FUNCTION public.process_due_withdrawal(p_request_id uuid, p_actor_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_req record;
  v_platform_wallet_id uuid;
  v_txn_id uuid;
BEGIN
  SELECT * INTO v_req
  FROM public.withdrawal_requests
  WHERE id = p_request_id
    AND status = 'SCHEDULED'
    AND (scheduled_for IS NULL OR scheduled_for <= now())
  FOR UPDATE SKIP LOCKED;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Withdrawal request not found, not due, or already being processed';
  END IF;

  SELECT id INTO v_platform_wallet_id
  FROM public.wallets
  WHERE is_platform = true AND currency = v_req.currency
  FOR UPDATE;

  IF v_platform_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Platform wallet for currency % not found', v_req.currency;
  END IF;

  UPDATE public.wallets SET balance = balance - v_req.amount, updated_at = now() WHERE id = v_platform_wallet_id;

  INSERT INTO public.ledger_transactions (reference_code, description, type)
  VALUES (v_req.reference_code || '-PAYOUT', 'Physical payout to user', 'BATCH_PAYOUT')
  RETURNING id INTO v_txn_id;

  INSERT INTO public.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (v_txn_id, v_platform_wallet_id, -v_req.amount);

  UPDATE public.withdrawal_requests SET status = 'COMPLETED', updated_at = now() WHERE id = v_req.id;


  RETURN jsonb_build_object(
    'withdrawal_id', v_req.id,
    'user_id', v_req.user_id,
    'amount', v_req.amount,
    'currency', v_req.currency,
    'reference', v_req.reference_code
  );
END;
$$;


-- Atomically applies realized P&L of a closed trade to the user's capital and high-water mark.
CREATE OR REPLACE FUNCTION public.apply_trade_close_pnl(p_user_id uuid, p_profit numeric)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF p_profit IS NULL OR p_profit = 'NaN'::numeric THEN
    RAISE EXCEPTION 'Profit must be a finite number';
  END IF;

  UPDATE public.user_risk_settings
  SET portfolio_capital = COALESCE(portfolio_capital, 0) + p_profit,
      high_water_mark_equity = GREATEST(COALESCE(high_water_mark_equity, 0), COALESCE(portfolio_capital, 0) + p_profit),
      updated_at = now()
  WHERE user_id = p_user_id;
END;
$$;


-- ----------------------------------------------------------------------------
-- 5. Subscriptions: server-priced checkouts, coupons, billing claims
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.subscription_checkouts (
  reference    text PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  plan         text NOT NULL DEFAULT 'alpha',
  amount_usd   numeric NOT NULL CHECK (amount_usd > 0),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency     text NOT NULL,
  status       text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'FAILED', 'EXPIRED')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  paid_at      timestamptz
);

CREATE INDEX IF NOT EXISTS subscription_checkouts_user_id_idx ON public.subscription_checkouts (user_id);

ALTER TABLE public.subscription_checkouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subscription_checkouts FROM anon, authenticated;
GRANT ALL ON TABLE public.subscription_checkouts TO service_role;


-- Called by paystack-webhook on charge.success for a SUB- reference.
-- Returns one of: ACTIVATED, ALREADY_PROCESSED, NOT_FOUND, CURRENCY_MISMATCH, AMOUNT_MISMATCH
CREATE OR REPLACE FUNCTION public.activate_subscription_checkout(
  p_reference text,
  p_paid_amount_minor bigint,
  p_currency text,
  p_customer_code text,
  p_auth_code text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_checkout record;
BEGIN
  SELECT * INTO v_checkout FROM public.subscription_checkouts WHERE reference = p_reference FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  IF v_checkout.status <> 'PENDING' THEN
    RETURN 'ALREADY_PROCESSED';
  END IF;

  IF upper(COALESCE(p_currency, '')) <> upper(v_checkout.currency) THEN
    UPDATE public.subscription_checkouts SET status = 'FAILED' WHERE reference = p_reference;
    RETURN 'CURRENCY_MISMATCH';
  END IF;

  IF p_paid_amount_minor IS NULL OR p_paid_amount_minor < v_checkout.amount_minor THEN
    UPDATE public.subscription_checkouts SET status = 'FAILED' WHERE reference = p_reference;
    RETURN 'AMOUNT_MISMATCH';
  END IF;

  UPDATE public.subscription_checkouts SET status = 'PAID', paid_at = now() WHERE reference = p_reference;

  INSERT INTO public.user_subscriptions (user_id, plan_tier, status, paystack_customer_code, paystack_auth_code,
                                         billing_amount_usd, next_billing_date, cancel_at_period_end, updated_at)
  VALUES (v_checkout.user_id, 'pro', 'active', p_customer_code, p_auth_code,
          v_checkout.amount_usd, now() + interval '30 days', false, now())
  ON CONFLICT (user_id) DO UPDATE SET
    plan_tier = 'pro',
    status = 'active',
    paystack_customer_code = COALESCE(EXCLUDED.paystack_customer_code, public.user_subscriptions.paystack_customer_code),
    paystack_auth_code = COALESCE(EXCLUDED.paystack_auth_code, public.user_subscriptions.paystack_auth_code),
    billing_amount_usd = EXCLUDED.billing_amount_usd,
    next_billing_date = EXCLUDED.next_billing_date,
    cancel_at_period_end = false,
    updated_at = now();

  UPDATE public.user_risk_settings SET is_live_execution_enabled = true WHERE user_id = v_checkout.user_id;

  RETURN 'ACTIVATED';
END;
$$;


CREATE TABLE IF NOT EXISTS public.coupons (
  code                  text PRIMARY KEY CHECK (code = upper(code)),
  free_days             integer NOT NULL CHECK (free_days > 0),
  post_trial_price_usd  numeric NOT NULL CHECK (post_trial_price_usd > 0),
  max_redemptions       integer CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  redemption_count      integer NOT NULL DEFAULT 0,
  active                boolean NOT NULL DEFAULT true,
  expires_at            timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.coupon_redemptions (
  code        text NOT NULL REFERENCES public.coupons(code) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  redeemed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (code, user_id)
);

ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupon_redemptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.coupons, public.coupon_redemptions FROM anon, authenticated;
GRANT ALL ON TABLE public.coupons, public.coupon_redemptions TO service_role;

-- Preserve the existing promotional code (previously hardcoded in the app), now single-use per user.
INSERT INTO public.coupons (code, free_days, post_trial_price_usd)
VALUES ('MYTRADEBUDDY', 90, 100)
ON CONFLICT (code) DO NOTHING;


-- Raises INVALID_COUPON / COUPON_EXHAUSTED / ALREADY_REDEEMED; returns {free_days, next_billing_date}.
CREATE OR REPLACE FUNCTION public.redeem_coupon(p_code text, p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_coupon record;
  v_next_billing timestamptz;
BEGIN
  SELECT * INTO v_coupon
  FROM public.coupons
  WHERE code = upper(trim(COALESCE(p_code, '')))
  FOR UPDATE;

  IF NOT FOUND OR NOT v_coupon.active OR (v_coupon.expires_at IS NOT NULL AND v_coupon.expires_at <= now()) THEN
    RAISE EXCEPTION 'INVALID_COUPON';
  END IF;

  IF v_coupon.max_redemptions IS NOT NULL AND v_coupon.redemption_count >= v_coupon.max_redemptions THEN
    RAISE EXCEPTION 'COUPON_EXHAUSTED';
  END IF;

  BEGIN
    INSERT INTO public.coupon_redemptions (code, user_id) VALUES (v_coupon.code, p_user_id);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'ALREADY_REDEEMED';
  END;

  UPDATE public.coupons SET redemption_count = redemption_count + 1 WHERE code = v_coupon.code;

  v_next_billing := now() + make_interval(days => v_coupon.free_days);

  INSERT INTO public.user_subscriptions (user_id, plan_tier, status, billing_amount_usd, next_billing_date, cancel_at_period_end, updated_at)
  VALUES (p_user_id, 'pro', 'active', v_coupon.post_trial_price_usd, v_next_billing, false, now())
  ON CONFLICT (user_id) DO UPDATE SET
    plan_tier = 'pro',
    status = 'active',
    billing_amount_usd = EXCLUDED.billing_amount_usd,
    next_billing_date = GREATEST(COALESCE(public.user_subscriptions.next_billing_date, now()), now()) + make_interval(days => v_coupon.free_days),
    cancel_at_period_end = false,
    updated_at = now()
  RETURNING next_billing_date INTO v_next_billing;

  RETURN jsonb_build_object('free_days', v_coupon.free_days, 'next_billing_date', v_next_billing);
END;
$$;


-- Recurring billing: claim a due subscription so overlapping runs cannot charge twice.
ALTER TABLE public.user_subscriptions ADD COLUMN IF NOT EXISTS billing_locked_at timestamptz;

CREATE OR REPLACE FUNCTION public.claim_subscription_for_billing(p_subscription_id uuid)
RETURNS SETOF public.user_subscriptions
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  UPDATE public.user_subscriptions
  SET billing_locked_at = now()
  WHERE id = p_subscription_id
    AND status = 'active'
    AND next_billing_date <= now()
    AND (billing_locked_at IS NULL OR billing_locked_at < now() - interval '1 hour')
  RETURNING *;
$$;



-- ----------------------------------------------------------------------------
-- 6. Database webhook triggers: fail closed when the vault secret is missing
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.edge_function_headers()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_webhook_secret text;
  v_service_key text;
BEGIN
  SELECT decrypted_secret INTO v_webhook_secret FROM vault.decrypted_secrets WHERE name = 'webhook_secret' LIMIT 1;
  SELECT decrypted_secret INTO v_service_key FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1;

  IF v_webhook_secret IS NULL OR v_webhook_secret = '' THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'Content-Type', 'application/json',
    'x-webhook-secret', v_webhook_secret,
    'Authorization', CASE WHEN v_service_key IS NULL OR v_service_key = '' THEN NULL ELSE 'Bearer ' || v_service_key END
  ));
END;
$$;

CREATE OR REPLACE FUNCTION public.trigger_trade_executor()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_headers jsonb := public.edge_function_headers();
BEGIN
  IF v_headers IS NULL THEN
    RAISE WARNING 'trigger_trade_executor: vault webhook_secret missing; agent-trade not notified for %', NEW.id;
    RETURN NEW;
  END IF;

  PERFORM net.http_post(
    url := 'https://ktezlusdkqlfdwqrldtn.supabase.co/functions/v1/agent-trade',
    body := jsonb_build_object(
      'type', TG_OP,
      'table', TG_TABLE_NAME,
      'schema', TG_TABLE_SCHEMA,
      'record', row_to_json(NEW),
      'old_record', row_to_json(OLD)
    ),
    headers := v_headers
  );

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trigger_telegram_broadcast()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_headers jsonb := public.edge_function_headers();
BEGIN
  IF v_headers IS NULL THEN
    RAISE WARNING 'trigger_telegram_broadcast: vault webhook_secret missing; broadcast skipped for %', NEW.id;
    RETURN NEW;
  END IF;

  PERFORM net.http_post(
    url := 'https://ktezlusdkqlfdwqrldtn.supabase.co/functions/v1/telegram-broadcast',
    body := jsonb_build_object(
      'type', TG_OP,
      'table', TG_TABLE_NAME,
      'schema', TG_TABLE_SCHEMA,
      'record', row_to_json(NEW),
      'old_record', row_to_json(OLD)
    ),
    headers := v_headers
  );

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_rejected_signal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_headers jsonb;
BEGIN
  IF NEW.status = 'REJECTED' AND OLD.status IS DISTINCT FROM 'REJECTED' THEN
    v_headers := public.edge_function_headers();
    IF v_headers IS NULL THEN
      RAISE WARNING 'handle_rejected_signal: vault webhook_secret missing; agent-trade not notified for %', NEW.id;
      RETURN NEW;
    END IF;

    PERFORM net.http_post(
      url := 'https://ktezlusdkqlfdwqrldtn.supabase.co/functions/v1/agent-trade',
      headers := v_headers,
      body := jsonb_build_object(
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

-- email-campaigns now requires authentication like every other function.
CREATE OR REPLACE FUNCTION public.trigger_email_onboarding()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_headers jsonb := public.edge_function_headers();
BEGIN
  IF v_headers IS NULL THEN
    RAISE WARNING 'trigger_email_onboarding: vault webhook_secret missing; onboarding email skipped for %', NEW.id;
    RETURN NEW;
  END IF;

  PERFORM net.http_post(
    url := 'https://ktezlusdkqlfdwqrldtn.supabase.co/functions/v1/email-campaigns',
    body := jsonb_build_object(
      'type', 'INSERT',
      'table', 'users',
      'schema', 'auth',
      'record', jsonb_build_object('id', NEW.id, 'email', NEW.email)
    ),
    headers := v_headers,
    timeout_milliseconds := 10000
  );

  RETURN NEW;
END;
$$;


-- ----------------------------------------------------------------------------
-- 7. Remove hardcoded admin-by-email bootstrap (admins are granted manually)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_admin_creation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.users (id, email, is_admin)
  VALUES (new.id, new.email, false)
  ON CONFLICT (id) DO NOTHING;
  RETURN new;
END;
$$;


-- ----------------------------------------------------------------------------
-- 8. Permissive policies
-- ----------------------------------------------------------------------------
-- market_context: 00007 already defines service_role / authenticated-read policies.
-- The 00010 policy had no TO clause, so it granted anon full write access.
DROP POLICY IF EXISTS "Enable all for service role" ON public.market_context;

-- trade_watchlists: writes are done by edge functions with service_role (bypasses RLS).
DROP POLICY IF EXISTS "Enable insert for service role" ON public.trade_watchlists;
DROP POLICY IF EXISTS "Enable update for service role" ON public.trade_watchlists;
DROP POLICY IF EXISTS "Enable read access for all users" ON public.trade_watchlists;
CREATE POLICY "Authenticated users can read watchlists" ON public.trade_watchlists
  FOR SELECT TO authenticated USING (true);


-- ----------------------------------------------------------------------------
-- 9. EXECUTE grants and search_path on SECURITY DEFINER functions
-- ----------------------------------------------------------------------------
-- Money-moving, admin and diagnostic RPCs are only callable by service_role.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'process_transfer', 'request_withdrawal', 'reverse_withdrawal', 'update_treasury_balance',
        'clear_deposit', 'confirm_deposit_payment', 'process_due_withdrawal', 'apply_trade_close_pnl',
        'activate_subscription_checkout', 'redeem_coupon', 'claim_subscription_for_billing',
        'get_total_assets', 'get_total_customer_liability',
        'check_cron_failures', 'check_http_response_errors', 'check_vault_secrets_health',
        'edge_function_headers',
        'allocate_virtual_pnl', 'handle_admin_creation', 'handle_new_user', 'handle_new_user_subscription',
        'handle_rejected_signal', 'trigger_auto_eject', 'trigger_email_onboarding',
        'trigger_telegram_broadcast', 'trigger_trade_executor', 'trigger_trade_execution',
        'protect_user_risk_settings', 'reset_daily_drawdown'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;

-- admin_approve_deposit checks is_admin() itself; it may be called by signed-in users.
REVOKE ALL ON FUNCTION public.admin_approve_deposit(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_approve_deposit(uuid) TO authenticated, service_role;

-- Pin search_path on every remaining SECURITY DEFINER function in public.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef
      AND NOT EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, extensions, pg_temp', fn);
  END LOOP;
END $$;


-- ----------------------------------------------------------------------------
-- 10. Indexes on hot and foreign-key columns
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS ledger_entries_wallet_id_idx ON public.ledger_entries (wallet_id);
CREATE INDEX IF NOT EXISTS ledger_entries_transaction_id_idx ON public.ledger_entries (transaction_id);
CREATE INDEX IF NOT EXISTS user_trades_user_id_idx ON public.user_trades (user_id);
CREATE INDEX IF NOT EXISTS user_trades_opportunity_id_idx ON public.user_trades (opportunity_id);
CREATE INDEX IF NOT EXISTS user_trades_status_idx ON public.user_trades (status);
CREATE INDEX IF NOT EXISTS user_trades_meta_api_order_id_idx ON public.user_trades (meta_api_order_id);
CREATE INDEX IF NOT EXISTS trade_opportunities_status_created_at_idx ON public.trade_opportunities (status, created_at);
CREATE INDEX IF NOT EXISTS withdrawal_requests_user_id_idx ON public.withdrawal_requests (user_id);
CREATE INDEX IF NOT EXISTS withdrawal_requests_status_scheduled_for_idx ON public.withdrawal_requests (status, scheduled_for);
CREATE INDEX IF NOT EXISTS deposit_requests_user_wallet_status_idx ON public.deposit_requests (user_id, wallet_id, status, created_at);
