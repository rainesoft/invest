-- invest_10: Paystack charges deposits in Ghana cedis; wallets stay in USD.
--
-- A deposit request now records what Paystack was asked to charge
-- (charge_currency, charge_amount_minor in pesewas) and the exchange rate
-- used. mark_deposit_paid() is the only way a Paystack payment moves a
-- deposit forward: it checks the payment against the recorded charge and
-- credits the wallet's ledger balance in one transaction, exactly once.
-- Touches only the invest schema.

ALTER TABLE invest.deposit_requests
  ADD COLUMN IF NOT EXISTS charge_currency text,
  ADD COLUMN IF NOT EXISTS charge_amount_minor bigint,
  ADD COLUMN IF NOT EXISTS fx_rate numeric,
  ADD COLUMN IF NOT EXISTS paid_at timestamptz;

COMMENT ON COLUMN invest.deposit_requests.amount IS
  'Amount credited to the wallet, in the wallet currency (USD).';
COMMENT ON COLUMN invest.deposit_requests.charge_currency IS
  'Currency Paystack charged the customer in (GHS). NULL on older requests: same as currency.';
COMMENT ON COLUMN invest.deposit_requests.charge_amount_minor IS
  'Amount Paystack was asked to charge, in the smallest unit (pesewas).';
COMMENT ON COLUMN invest.deposit_requests.fx_rate IS
  'charge_currency per one unit of currency, as used for this deposit.';

ALTER TABLE invest.deposit_requests DROP CONSTRAINT IF EXISTS deposit_charge_amount_positive;
ALTER TABLE invest.deposit_requests
  ADD CONSTRAINT deposit_charge_amount_positive
  CHECK (charge_amount_minor IS NULL OR charge_amount_minor > 0);
ALTER TABLE invest.deposit_requests DROP CONSTRAINT IF EXISTS deposit_fx_rate_positive;
ALTER TABLE invest.deposit_requests
  ADD CONSTRAINT deposit_fx_rate_positive CHECK (fx_rate IS NULL OR fx_rate > 0);

-- Returns 'paid', 'already_processed', 'mismatch' or 'not_found'.
-- A payment that does not match the recorded charge is not credited: the
-- request moves to PAYMENT_MISMATCH for an admin to look at.
CREATE OR REPLACE FUNCTION invest.mark_deposit_paid(
  p_reference text, p_paid_currency text, p_paid_amount_minor bigint
) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
DECLARE
  v_req invest.deposit_requests;
  v_expected_currency text;
  v_expected_minor bigint;
BEGIN
  SELECT * INTO v_req FROM invest.deposit_requests
  WHERE reference_code = p_reference FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_req.status <> 'PENDING_PAYMENT' THEN
    RETURN 'already_processed';
  END IF;

  -- Requests made before invest_10 were charged in the wallet currency.
  v_expected_currency := coalesce(v_req.charge_currency, v_req.currency);
  v_expected_minor := coalesce(v_req.charge_amount_minor, round(v_req.amount * 100)::bigint);

  IF upper(coalesce(p_paid_currency, '')) <> upper(v_expected_currency)
     OR p_paid_amount_minor IS DISTINCT FROM v_expected_minor THEN
    UPDATE invest.deposit_requests
    SET status = 'PAYMENT_MISMATCH', updated_at = now()
    WHERE id = v_req.id;
    RETURN 'mismatch';
  END IF;

  UPDATE invest.wallets
  SET ledger_balance = ledger_balance + v_req.amount
  WHERE id = v_req.wallet_id AND user_id = v_req.user_id AND currency = v_req.currency;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The wallet does not match this deposit';
  END IF;

  UPDATE invest.deposit_requests
  SET status = 'PENDING_CLEARANCE', paid_at = now(), updated_at = now()
  WHERE id = v_req.id;
  RETURN 'paid';
END $$;

REVOKE EXECUTE ON FUNCTION invest.mark_deposit_paid(text, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION invest.mark_deposit_paid(text, text, bigint) TO service_role;
