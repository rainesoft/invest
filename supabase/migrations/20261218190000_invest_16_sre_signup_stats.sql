-- invest 16: signup-email health numbers for agent-sre.
-- Counts only, for RaineInvest users (invest.users), from the shared auth.users.
-- Read-only; callable by the service role only. Touches the invest schema only.

CREATE OR REPLACE FUNCTION invest.sre_signup_email_stats()
RETURNS TABLE (signups_7d integer, unconfirmed_over_24h integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = invest, pg_temp AS $$
  SELECT
    count(*)::integer,
    count(*) FILTER (WHERE a.email_confirmed_at IS NULL AND a.created_at < now() - interval '24 hours')::integer
  FROM invest.users u
  JOIN auth.users a ON a.id = u.id
  WHERE a.created_at > now() - interval '7 days';
$$;

REVOKE EXECUTE ON FUNCTION invest.sre_signup_email_stats() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION invest.sre_signup_email_stats() TO service_role;
