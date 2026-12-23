-- Run AFTER edge functions are deployed and vault secrets invest_* exist.
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- ─── Cron jobs (shared pg_cron: every RaineInvest job is named invest-*) ───
-- invest-position-manager, invest-exness-history-sync and invest-weekend-defense
-- act on the MetaApi broker account, but only on orders and positions the
-- platform placed (their IDs are in invest.user_trades). Orders and positions
-- opened by hand on the same account are never cancelled, closed or modified.
-- invest-agent-trade is defined below but not scheduled: agent-trade ignores an
-- empty body, and position-manager already runs the pending-order executor.
-- ─── Schedule (all times UTC; cron does not follow daylight saving) ───
-- Paced to the agents' own gates and candle closes:
--  * agent-news at :55, so the bias is fresh when agent-day runs at :01.
--  * agent-day trades 30m bars: one minute after each close (:01/:31), only
--    06:00-18:00 on weekdays (its liquidity gates skip non-crypto symbols
--    18:30-06:00); crypto alone runs hourly the rest of the time.
--  * agent-swing trades 1D bars: once just after the 22:00 daily close (after
--    the 21:00-22:15 rollover gate) plus once at the London open (US indices:
--    the New York open). Jobs are staggered and forex is split in two so each
--    run stays well inside the 150s limit.
--  * US stocks: 14:45, 15 minutes after the winter NYSE open (13:45 in summer).
SELECT cron.schedule('invest-agent-news', '55 * * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-news',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-day', '1,31 6-17 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-day',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
-- Forex majors on 30m bars, same hours as invest-agent-day (the Asian-session and
-- late-session gates skip them 18:30-06:00). Split in two and offset from :01/:31
-- so each run stays inside the 150s limit and MetaApi requests are spread out.
-- A 0.01 lot is about $0.06-0.10 per pip, so intraday stops fit small accounts.
SELECT cron.schedule('invest-agent-day-fx-majors', '6,36 6-17 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-day',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-day-fx-majors-2', '11,41 6-17 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-day',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["USDCHF", "USDCAD", "NZDUSD"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-day-crypto', '1 0-5,18-23 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-day',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["BTCUSD", "ETHUSD"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
-- agent-day's weekend crypto gate blocks Friday 21:00-24:00 and Sunday before
-- 18:00 UTC, so Sunday runs start at 18:00.
SELECT cron.schedule('invest-agent-day-crypto-weekend', '1 18-23 * * 0', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-day',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["BTCUSD", "ETHUSD"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
-- Saturday: BTC/ETH every 2 hours (the weekend crypto gate leaves Saturday open).
SELECT cron.schedule('invest-agent-day-crypto-saturday', '1 */2 * * 6', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-day',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["BTCUSD", "ETHUSD"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-fx-majors-close', '20 22 * * 0-4', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-fx-crosses-close', '23 22 * * 0-4', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["USDCHF", "NZDUSD", "EURJPY", "GBPJPY"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-commodities-close', '26 22 * * 0-4', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["XAUUSD", "XAGUSD", "UKOIL", "USOIL"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-indices-close', '29 22 * * 0-4', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["US30", "NAS100", "SPX500", "GER30", "JP225"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-fx-majors-london', '17 7 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-fx-crosses-london', '22 7 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["USDCHF", "NZDUSD", "EURJPY", "GBPJPY"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-commodities-london', '27 7 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["XAUUSD", "XAGUSD", "UKOIL", "USOIL"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
-- Weekly post-mortem: Saturday 08:23 UTC, after the Friday close. Reads the last 7 days of
-- scored signals and trades, labels shadow_ledger outcomes, and sends the summary and the
-- LLM risk review to the admin Telegram chat. Writes WEEKLY_POST_MORTEM_GENERATED to audit_log.
SELECT cron.schedule('invest-agent-post-mortem', '23 8 * * 6', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-post-mortem',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"mode": "ALL", "days": 7}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-indices-ny', '35 14 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["US30", "NAS100", "SPX500", "GER30", "JP225"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-stocks', '45 14 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["AAPL", "MSFT", "NVDA", "GOOGL", "AMZN", "TSLA", "META"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-crypto', '5 0,12 * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["BTCUSD", "ETHUSD"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
-- ─── Monitoring, outcomes and the daily drawdown reset ───
SELECT cron.schedule('invest-agent-sre', '15 * * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-sre',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-trade', '3-59/5 * * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-trade',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-exness-history-sync', '*/15 * * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/exness-history-sync',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-reset-daily-drawdown', '0 22 * * *', $cron$
  SELECT invest.reset_daily_drawdown();
$cron$);
SELECT cron.schedule('invest-position-manager', '*/5 * * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-trade',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"action":"MANAGE_POSITIONS"}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-resolve-outcomes', '*/10 * * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/resolve-outcomes',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
-- Shadow test of the daily Donchian breakout (rule-signals): just after the daily bar closes.
-- Stores signals with edge_shadow = true; nothing is published or traded.
SELECT cron.schedule('invest-rule-signals', '20 0 * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/rule-signals',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
$cron$);
-- Shadow test of the 4h Donchian breakout with the trend filter (rule-signals, source
-- rule-donchian-4h): 25 minutes after each 4h bar closes (00:00, 04:00 ... UTC). Always shadow:
-- stored and scored, never published or traded.
SELECT cron.schedule('invest-rule-signals-4h', '25 */4 * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/rule-signals',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"timeframe":"4h"}'::jsonb,
      timeout_milliseconds := 120000
    );
$cron$);
-- Hourly at :45: agent-treasury SNAPSHOT (default action). Recomputes the solvency ratio from
-- customer liability and treasury accounts, saves a treasury_snapshots row and updates the
-- verdict in system_settings.treasury_status (agent-trade refuses to trade when it is not
-- solvent). It moves no money: clearing deposits needs an explicit CLEAR_DEPOSIT call.
SELECT cron.schedule('invest-agent-treasury', '45 * * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-treasury',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"action": "SNAPSHOT"}'::jsonb,
      timeout_milliseconds := 60000
    );
$cron$);
SELECT cron.schedule('invest-weekend-defense', '30 20 * * 5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-trade',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := jsonb_build_object('action', 'WEEKEND_DEFENSE'),
      timeout_milliseconds := 150000
    );
$cron$);

-- Daily at 06:17 UTC: charge Pro subscriptions that are due (reference SUB-<id>-<due date>,
-- looked up before charging, so a repeat run never charges a period twice).
SELECT cron.schedule('invest-recurring-billing', '17 6 * * *', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/process-recurring-billing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
