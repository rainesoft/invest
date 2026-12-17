-- invest_11: the signup email trigger authenticates to email-campaigns.
--
-- email-campaigns now refuses callers without a secret. The trigger on
-- invest.users sends invest_webhook_secret in x-webhook-secret, as the
-- Telegram broadcast trigger already does. If the secret is missing the
-- email is skipped: a signup must never fail because of an email.
-- Touches only the invest schema.

CREATE OR REPLACE FUNCTION invest.trigger_email_onboarding() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
DECLARE
  webhook_url text := 'https://gllwpzoiiqajxqznwago.supabase.co/functions/v1';
  secret_val text;
BEGIN
  SELECT decrypted_secret INTO secret_val
  FROM vault.decrypted_secrets WHERE name = 'invest_webhook_secret' LIMIT 1;
  IF secret_val IS NULL OR secret_val = '' THEN
    RAISE WARNING 'invest_webhook_secret is missing; skipping the onboarding email';
    RETURN NEW;
  END IF;

  PERFORM net.http_post(
    url := webhook_url || '/email-campaigns',
    body := jsonb_build_object(
      'type', 'INSERT',
      'table', 'users',
      'schema', 'auth',
      'record', jsonb_build_object('id', NEW.id, 'email', NEW.email)
    ),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-webhook-secret', secret_val
    ),
    timeout_milliseconds := 10000
  );
  RETURN NEW;
END $$;

REVOKE EXECUTE ON FUNCTION invest.trigger_email_onboarding() FROM PUBLIC, anon, authenticated;
