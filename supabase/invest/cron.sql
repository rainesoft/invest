-- Run AFTER edge functions are deployed and vault secrets invest_* exist.
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- ─── Cron jobs (shared pg_cron: every RaineInvest job is named invest-*) ───
SELECT cron.schedule('invest-agent-day', '*/30 * * * *', $cron$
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
SELECT cron.schedule('invest-agent-news', '0 * * * *', $cron$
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
SELECT cron.schedule('invest-agent-swing-commodities', '4 */4 * * 1-5', $cron$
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
SELECT cron.schedule('invest-agent-swing-crypto', '2 */3 * * *', $cron$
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
SELECT cron.schedule('invest-agent-swing-forex', '0 */4 * * 1-5', $cron$
  SELECT net.http_post(
      url := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1/agent-swing',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'invest_cron_secret' LIMIT 1)
      ),
      body := '{"symbols": ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "NZDUSD", "EURJPY", "GBPJPY"]}'::jsonb,
      timeout_milliseconds := 150000
    );
$cron$);
SELECT cron.schedule('invest-agent-swing-indices', '6 */4 * * 1-5', $cron$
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
SELECT cron.schedule('invest-agent-swing-stocks', '0 22 * * 0', $cron$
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
SELECT cron.schedule('invest-agent-swing-stocks-daily', '30 13 * * 1-5', $cron$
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

-- Daily at 06:17 UTC: charge Pro subscriptions that are due (reference SUB-<id>-<YYYY-MM>
-- makes a repeat run in the same month a no-op at Paystack).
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
