-- Keeps every risk setting in a sane range, whatever writes the row.
-- They are fractions (0.01 = 1%). The onboarding page used to store 1.0 (100% of
-- capital per trade) and 5.0 (a 500% daily loss limit that never trips), and
-- signed-in users can write these columns directly, so the database enforces it.
-- The ranges match the clamps in /api/settings.
-- Touches only schema "invest". Safe to run more than once. Run after invest_08.

-- Repair any row that is already out of range, so the checks can be added.
UPDATE invest.user_risk_settings SET risk_per_trade_pct = 0.01
WHERE risk_per_trade_pct IS NULL OR risk_per_trade_pct < 0.001 OR risk_per_trade_pct > 0.2;
UPDATE invest.user_risk_settings SET max_daily_drawdown_pct = 0.05
WHERE max_daily_drawdown_pct IS NULL OR max_daily_drawdown_pct < 0.01 OR max_daily_drawdown_pct > 1;
UPDATE invest.user_risk_settings SET max_drawdown_pct = 0.05
WHERE max_drawdown_pct IS NULL OR max_drawdown_pct < 0.01 OR max_drawdown_pct > 1;
UPDATE invest.user_risk_settings SET max_portfolio_heat_pct = 0.10
WHERE max_portfolio_heat_pct IS NULL OR max_portfolio_heat_pct < 0.01 OR max_portfolio_heat_pct > 1;

ALTER TABLE invest.user_risk_settings DROP CONSTRAINT IF EXISTS risk_per_trade_pct_range;
ALTER TABLE invest.user_risk_settings ADD CONSTRAINT risk_per_trade_pct_range
  CHECK (risk_per_trade_pct BETWEEN 0.001 AND 0.2);
ALTER TABLE invest.user_risk_settings DROP CONSTRAINT IF EXISTS max_daily_drawdown_pct_range;
ALTER TABLE invest.user_risk_settings ADD CONSTRAINT max_daily_drawdown_pct_range
  CHECK (max_daily_drawdown_pct BETWEEN 0.01 AND 1);
ALTER TABLE invest.user_risk_settings DROP CONSTRAINT IF EXISTS max_drawdown_pct_range;
ALTER TABLE invest.user_risk_settings ADD CONSTRAINT max_drawdown_pct_range
  CHECK (max_drawdown_pct BETWEEN 0.01 AND 1);
ALTER TABLE invest.user_risk_settings DROP CONSTRAINT IF EXISTS max_portfolio_heat_pct_range;
ALTER TABLE invest.user_risk_settings ADD CONSTRAINT max_portfolio_heat_pct_range
  CHECK (max_portfolio_heat_pct BETWEEN 0.01 AND 1);
