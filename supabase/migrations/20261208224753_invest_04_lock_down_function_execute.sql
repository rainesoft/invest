-- All invest RPCs are called with the service role (edge functions, Next.js API routes).
-- SECURITY DEFINER functions such as request_withdrawal(p_user_id, ...) must not be callable from the browser.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA invest FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA invest REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA invest REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA invest TO service_role;
GRANT EXECUTE ON FUNCTION invest.ensure_user() TO authenticated;
