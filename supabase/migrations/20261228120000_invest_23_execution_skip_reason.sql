-- Signal/trade separation (27 Dec 2026). A signal is judged on its quality and stays APPROVED and
-- published when no account can trade it; agent-trade records here why the trade was skipped
-- (risk budget at the minimum lot, open-risk cap, drawdown breaker). Null means not skipped.
ALTER TABLE invest.trade_opportunities ADD COLUMN IF NOT EXISTS execution_skip_reason text;
COMMENT ON COLUMN invest.trade_opportunities.execution_skip_reason IS
  'Why agent-trade placed no trade for this APPROVED signal (account-level block). The signal itself stays valid.';
