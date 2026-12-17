-- Manual withdrawal payouts: an admin sends the money, then marks the request as
-- paid, or cancels it and the customer gets the full amount back.
-- Touches only schema "invest". Safe to run more than once. Run after invest_07.

ALTER TABLE invest.withdrawal_requests
  ADD COLUMN IF NOT EXISTS payout_reference text,
  ADD COLUMN IF NOT EXISTS cancel_reason text,
  ADD COLUMN IF NOT EXISTS closed_by uuid,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz;

-- A negative amount would add money to a wallet instead of taking it out.
-- request_withdrawal inserts this row last, so a refused row undoes everything.
ALTER TABLE invest.withdrawal_requests DROP CONSTRAINT IF EXISTS withdrawal_amount_positive;
ALTER TABLE invest.withdrawal_requests ADD CONSTRAINT withdrawal_amount_positive CHECK (amount > 0) NOT VALID;
ALTER TABLE invest.deposit_requests DROP CONSTRAINT IF EXISTS deposit_amount_positive;
ALTER TABLE invest.deposit_requests ADD CONSTRAINT deposit_amount_positive CHECK (amount > 0) NOT VALID;

-- The platform wallet's balance is floored at zero here because trade results
-- already floor it (see allocate_virtual_pnl), so it can be lower than the sum of
-- open withdrawals. The ledger entries always record the exact amounts.

CREATE OR REPLACE FUNCTION invest.complete_withdrawal(p_withdrawal_id uuid, p_admin_id uuid, p_payout_reference text)
  RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
DECLARE
  v_req invest.withdrawal_requests;
  v_platform_wallet_id uuid;
  v_txn_id uuid;
BEGIN
  IF COALESCE(trim(p_payout_reference), '') = '' THEN
    RAISE EXCEPTION 'A payment reference is required';
  END IF;
  SELECT * INTO v_req FROM invest.withdrawal_requests WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Withdrawal request not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_req.status NOT IN ('SCHEDULED', 'PENDING') THEN
    RAISE EXCEPTION 'This withdrawal is already %', v_req.status;
  END IF;
  SELECT id INTO v_platform_wallet_id FROM invest.wallets WHERE is_platform AND currency = v_req.currency;
  IF v_platform_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Platform wallet for % not found', v_req.currency;
  END IF;

  UPDATE invest.wallets SET balance = GREATEST(0, balance - v_req.amount) WHERE id = v_platform_wallet_id;
  INSERT INTO invest.ledger_transactions (reference_code, description, type)
  VALUES (v_req.reference_code || '-PAID', 'Withdrawal paid to customer', 'WITHDRAWAL_PAYOUT')
  RETURNING id INTO v_txn_id;
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (v_txn_id, v_platform_wallet_id, -v_req.amount);

  UPDATE invest.withdrawal_requests
  SET status = 'COMPLETED', payout_reference = trim(p_payout_reference), closed_by = p_admin_id, closed_at = now()
  WHERE id = v_req.id;
  RETURN jsonb_build_object('user_id', v_req.user_id, 'amount', v_req.amount, 'currency', v_req.currency);
END $$;

CREATE OR REPLACE FUNCTION invest.cancel_withdrawal(p_withdrawal_id uuid, p_admin_id uuid, p_reason text)
  RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
DECLARE
  v_req invest.withdrawal_requests;
  v_platform_wallet_id uuid;
  v_revenue_wallet_id uuid;
  v_refund numeric;
  v_txn_id uuid;
BEGIN
  IF COALESCE(trim(p_reason), '') = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  SELECT * INTO v_req FROM invest.withdrawal_requests WHERE id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Withdrawal request not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_req.status NOT IN ('SCHEDULED', 'PENDING') THEN
    RAISE EXCEPTION 'This withdrawal is already %', v_req.status;
  END IF;
  SELECT id INTO v_platform_wallet_id FROM invest.wallets WHERE is_platform AND currency = v_req.currency;
  SELECT id INTO v_revenue_wallet_id FROM invest.wallets WHERE is_revenue AND currency = v_req.currency;
  IF v_platform_wallet_id IS NULL OR v_revenue_wallet_id IS NULL THEN
    RAISE EXCEPTION 'Platform or revenue wallet for % not found', v_req.currency;
  END IF;

  -- Undo request_withdrawal: the customer gets the payout and the fee back.
  v_refund := v_req.amount + v_req.performance_fee;
  UPDATE invest.wallets SET balance = GREATEST(0, balance - v_req.amount) WHERE id = v_platform_wallet_id;
  UPDATE invest.wallets SET balance = GREATEST(0, balance - v_req.performance_fee) WHERE id = v_revenue_wallet_id;
  UPDATE invest.wallets
  SET balance = balance + v_refund, watermark_principal = watermark_principal + v_req.principal_withdrawn
  WHERE id = v_req.wallet_id;

  INSERT INTO invest.ledger_transactions (reference_code, description, type)
  VALUES (v_req.reference_code || '-REV', 'Withdrawal cancelled', 'WITHDRAWAL_REFUND')
  RETURNING id INTO v_txn_id;
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount) VALUES
    (v_txn_id, v_platform_wallet_id, -v_req.amount),
    (v_txn_id, v_req.wallet_id, v_refund);
  IF v_req.performance_fee > 0 THEN
    INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount)
    VALUES (v_txn_id, v_revenue_wallet_id, -v_req.performance_fee);
  END IF;

  UPDATE invest.withdrawal_requests
  SET status = 'CANCELLED', cancel_reason = trim(p_reason), closed_by = p_admin_id, closed_at = now()
  WHERE id = v_req.id;
  RETURN jsonb_build_object('user_id', v_req.user_id, 'refunded', v_refund, 'currency', v_req.currency);
END $$;

REVOKE EXECUTE ON FUNCTION invest.complete_withdrawal(uuid, uuid, text), invest.cancel_withdrawal(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION invest.complete_withdrawal(uuid, uuid, text), invest.cancel_withdrawal(uuid, uuid, text)
  TO service_role;
