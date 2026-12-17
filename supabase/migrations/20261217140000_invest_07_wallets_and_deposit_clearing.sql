-- Gives every RaineInvest user a USD wallet, creates the shared USD wallets that
-- withdrawals and trade results need, and clears deposits in one step that also
-- records them as principal, so the profit fee is never charged on a deposit.
-- Touches only schema "invest". Safe to run more than once. Run after invest_06.

-- ─── Shared USD wallets ───
INSERT INTO invest.wallets (is_platform, is_revenue, currency) VALUES (true, false, 'USD')
ON CONFLICT (currency) WHERE (is_platform = true) DO NOTHING;
INSERT INTO invest.wallets (is_platform, is_revenue, currency) VALUES (false, true, 'USD')
ON CONFLICT (currency) WHERE (is_revenue = true) DO NOTHING;

-- ─── One USD wallet per user, created with the account ───
CREATE OR REPLACE FUNCTION invest.create_user_wallet() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
BEGIN
  INSERT INTO invest.wallets (user_id, currency) VALUES (NEW.id, 'USD')
  ON CONFLICT (user_id, currency) WHERE (is_platform = false) DO NOTHING;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS create_user_wallet ON invest.users;
CREATE TRIGGER create_user_wallet
  AFTER INSERT ON invest.users
  FOR EACH ROW EXECUTE FUNCTION invest.create_user_wallet();

INSERT INTO invest.wallets (user_id, currency)
SELECT u.id, 'USD' FROM invest.users u
ON CONFLICT (user_id, currency) WHERE (is_platform = false) DO NOTHING;

-- ─── Clear a deposit: all of it happens, or none of it ───
CREATE OR REPLACE FUNCTION invest.clear_deposit(p_deposit_id uuid) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
DECLARE
  v_req invest.deposit_requests;
  v_txn_id uuid;
BEGIN
  SELECT * INTO v_req FROM invest.deposit_requests WHERE id = p_deposit_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Deposit request not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_req.status <> 'PENDING_CLEARANCE' THEN
    RAISE EXCEPTION 'Deposit is in status: %. Only PENDING_CLEARANCE can be cleared.', v_req.status;
  END IF;
  IF v_req.amount <= 0 THEN
    RAISE EXCEPTION 'Deposit amount must be more than zero';
  END IF;

  -- watermark_principal is the money the customer put in. request_withdrawal
  -- charges its fee only on the balance above it.
  UPDATE invest.wallets
  SET balance = balance + v_req.amount,
      watermark_principal = watermark_principal + v_req.amount
  WHERE id = v_req.wallet_id AND user_id = v_req.user_id AND currency = v_req.currency;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The wallet does not match this deposit';
  END IF;

  INSERT INTO invest.ledger_transactions (reference_code, description, type)
  VALUES (v_req.reference_code, 'Deposit Cleared', 'DEPOSIT')
  RETURNING id INTO v_txn_id;
  INSERT INTO invest.ledger_entries (transaction_id, wallet_id, amount)
  VALUES (v_txn_id, v_req.wallet_id, v_req.amount);

  UPDATE invest.deposit_requests SET status = 'CLEARED' WHERE id = v_req.id;

  RETURN jsonb_build_object(
    'user_id', v_req.user_id, 'amount', v_req.amount, 'reference_code', v_req.reference_code);
END $$;

REVOKE EXECUTE ON FUNCTION invest.create_user_wallet(), invest.clear_deposit(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION invest.clear_deposit(uuid) TO service_role;
