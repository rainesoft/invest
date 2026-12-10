SELECT pg_catalog.set_config('search_path', '', false);
CREATE TABLE invest.agent_verdicts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    trace_id uuid NOT NULL,
    opportunity_id uuid,
    agent_name text NOT NULL,
    verdict text NOT NULL,
    reasoning text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT agent_verdicts_verdict_check CHECK ((verdict = ANY (ARRAY['APPROVE'::text, 'VETO'::text, 'ABSTAIN'::text])))
);
CREATE TABLE invest.audit_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor_type text,
    actor_id uuid,
    action text,
    entity_type text,
    entity_id uuid,
    payload_json jsonb,
    hash text,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE invest.deposit_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    wallet_id uuid NOT NULL,
    amount numeric NOT NULL,
    currency text NOT NULL,
    status text DEFAULT 'PENDING_PAYMENT'::text NOT NULL,
    reference_code text NOT NULL,
    payment_gateway text DEFAULT 'paystack'::text,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL
);
CREATE TABLE invest.executions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid,
    price numeric,
    qty numeric,
    fee numeric,
    ts timestamp with time zone DEFAULT now(),
    raw_fill jsonb,
    user_id uuid
);
CREATE TABLE invest.ledger_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    transaction_id uuid NOT NULL,
    wallet_id uuid NOT NULL,
    amount numeric NOT NULL,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL
);
CREATE TABLE invest.ledger_transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    reference_code text NOT NULL,
    description text NOT NULL,
    type text NOT NULL,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL
);
CREATE TABLE invest.market_context (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    symbol text NOT NULL,
    agent_persona text NOT NULL,
    timeframe text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    expires_at timestamp with time zone,
    key_levels jsonb,
    macro_bias text,
    invalidation_price numeric,
    narrative text,
    trace_id uuid,
    CONSTRAINT market_context_macro_bias_check CHECK ((macro_bias = ANY (ARRAY['BULLISH'::text, 'BEARISH'::text, 'NEUTRAL'::text])))
);
COMMENT ON TABLE invest.market_context IS 'Shared intelligence layer for the multi-agent trading council. Agents write key levels, Fibonacci zones, and macro bias here so other agents can read them before generating signals.';
CREATE TABLE invest.market_data_pti (
    symbol text NOT NULL,
    timeframe text NOT NULL,
    ts timestamp with time zone NOT NULL,
    o numeric,
    h numeric,
    l numeric,
    c numeric,
    v numeric,
    revision integer DEFAULT 0 NOT NULL,
    hash text
);
CREATE TABLE invest.orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    trade_id uuid,
    broker text,
    client_order_id text,
    type text,
    side text,
    qty numeric,
    price numeric,
    status text,
    raw_request jsonb,
    raw_response jsonb,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE invest.profit_take_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    trade_id uuid,
    price numeric,
    status text DEFAULT 'PENDING'::text,
    created_at timestamp with time zone DEFAULT now(),
    expires_at timestamp with time zone,
    decision_at timestamp with time zone,
    CONSTRAINT profit_take_requests_status_check CHECK ((status = ANY (ARRAY['PENDING'::text, 'APPROVED'::text, 'DENIED'::text, 'EXPIRED'::text])))
);
CREATE TABLE invest.risk_limits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    scope text,
    cap_type text,
    value numeric,
    active boolean DEFAULT true
);
CREATE TABLE invest.shadow_ledger (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    symbol text NOT NULL,
    timeframe text NOT NULL,
    side text NOT NULL,
    entry_price numeric,
    take_profit numeric,
    stop_loss numeric,
    status text DEFAULT 'PENDING'::text,
    created_at timestamp with time zone DEFAULT now(),
    evaluated_at timestamp with time zone
);
CREATE TABLE invest.system_settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now()
);
CREATE TABLE invest.trade_opportunities (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    report_id uuid,
    strategy_id uuid,
    model_id uuid,
    model_version text,
    symbol text NOT NULL,
    side text NOT NULL,
    timeframe text NOT NULL,
    entry_plan_json jsonb,
    stop_plan_json jsonb,
    take_profit_json jsonb,
    risk_summary text,
    expected_return numeric,
    confidence numeric,
    ai_summary text,
    ai_risks text,
    status text DEFAULT 'PENDING_APPROVAL'::text,
    created_at timestamp with time zone DEFAULT now(),
    r_multiple numeric,
    closed_at timestamp with time zone,
    is_archived boolean DEFAULT false,
    trace_id uuid,
    source text,
    CONSTRAINT trade_opportunities_side_check CHECK ((side = ANY (ARRAY['LONG'::text, 'SHORT'::text]))),
    CONSTRAINT trade_opportunities_status_check CHECK ((status = ANY (ARRAY['PENDING_APPROVAL'::text, 'PUBLISHED'::text, 'ACTIVE'::text, 'EXECUTED'::text, 'APPROVED'::text, 'REJECTED'::text, 'WON'::text, 'LOST'::text, 'EXPIRED'::text])))
);
CREATE TABLE invest.trade_watchlists (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    symbol text NOT NULL,
    direction text NOT NULL,
    status text DEFAULT 'WATCHING'::text NOT NULL,
    macro_score text NOT NULL,
    source_agent text NOT NULL,
    current_price numeric,
    context jsonb,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    triggered_at timestamp with time zone,
    CONSTRAINT trade_watchlists_direction_check CHECK ((direction = ANY (ARRAY['LONG'::text, 'SHORT'::text]))),
    CONSTRAINT trade_watchlists_status_check CHECK ((status = ANY (ARRAY['WATCHING'::text, 'TRIGGERED'::text, 'EXPIRED'::text, 'CANCELLED'::text])))
);
CREATE TABLE invest.treasury_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    account_name text NOT NULL,
    account_type text NOT NULL,
    currency text DEFAULT 'USD'::text NOT NULL,
    balance numeric DEFAULT 0.00 NOT NULL,
    sync_method text NOT NULL,
    last_synced_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL
);
CREATE TABLE invest.treasury_snapshots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    snapshot_timestamp timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    total_customer_liability numeric NOT NULL,
    bank_total numeric NOT NULL,
    exness_master_total numeric NOT NULL,
    total_assets numeric NOT NULL,
    solvency_ratio numeric NOT NULL,
    notes text
);
CREATE TABLE invest.user_risk_settings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    portfolio_capital numeric DEFAULT 10000 NOT NULL,
    risk_per_trade_pct numeric DEFAULT 0.01 NOT NULL,
    max_portfolio_heat_pct numeric DEFAULT 0.10 NOT NULL,
    is_live_execution_enabled boolean DEFAULT false,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    max_spread_points numeric DEFAULT 50,
    is_admin boolean DEFAULT false,
    active_broker text DEFAULT 'ALPACA'::text,
    max_volume_per_trade numeric DEFAULT 50,
    alpaca_key text,
    alpaca_secret text,
    auto_trade_enabled boolean DEFAULT false,
    sync_trailing_stops boolean DEFAULT false,
    auto_trade_tiers text[] DEFAULT '{}'::text[],
    telegram_bot_token text,
    telegram_chat_id text,
    high_water_mark_equity numeric DEFAULT 0,
    max_drawdown_pct numeric DEFAULT 0.05,
    use_partial_profit_taking boolean DEFAULT true,
    is_master_account boolean DEFAULT false NOT NULL,
    vps_last_heartbeat timestamp with time zone,
    telegram_link_token text,
    daily_starting_equity numeric,
    max_daily_drawdown_pct numeric DEFAULT 0.05,
    news_shield_enabled boolean DEFAULT true,
    news_auto_flatten_enabled boolean DEFAULT false,
    news_cancel_pending_orders boolean DEFAULT true,
    news_alert_minutes_before integer DEFAULT 15
);
CREATE TABLE invest.user_subscriptions (
    id uuid DEFAULT extensions.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    paystack_customer_code text,
    paystack_subscription_code text,
    plan_tier text DEFAULT 'free'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    paystack_auth_code text,
    billing_amount_usd numeric,
    next_billing_date timestamp with time zone,
    cancel_at_period_end boolean DEFAULT false NOT NULL
);
CREATE TABLE invest.user_trades (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    symbol text NOT NULL,
    side text NOT NULL,
    volume numeric NOT NULL,
    risk_amount numeric NOT NULL,
    status text DEFAULT 'PENDING'::text NOT NULL,
    meta_api_order_id text,
    error_message text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    profit_usd numeric,
    close_price numeric,
    closed_at timestamp with time zone,
    trade_type text DEFAULT 'STANDARD'::text NOT NULL,
    open_price numeric
);
CREATE TABLE invest.users (
    id uuid NOT NULL,
    email text,
    is_admin boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL
);
CREATE TABLE invest.wallets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    is_platform boolean DEFAULT false NOT NULL,
    currency text DEFAULT 'USD'::text NOT NULL,
    balance numeric DEFAULT 0.00 NOT NULL,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    watermark_principal numeric DEFAULT 0.00 NOT NULL,
    is_revenue boolean DEFAULT false NOT NULL,
    ledger_balance numeric DEFAULT 0.00 NOT NULL,
    CONSTRAINT balance_must_be_positive CHECK ((balance >= (0)::numeric)),
    CONSTRAINT ledger_balance_must_be_positive CHECK ((ledger_balance >= 0.00))
);
CREATE TABLE invest.withdrawal_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    wallet_id uuid NOT NULL,
    amount numeric NOT NULL,
    currency text NOT NULL,
    status text DEFAULT 'PENDING'::text NOT NULL,
    reference_code text NOT NULL,
    payment_gateway text DEFAULT 'paystack'::text,
    destination_details jsonb,
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    performance_fee numeric DEFAULT 0.00 NOT NULL,
    principal_withdrawn numeric DEFAULT 0.00 NOT NULL,
    scheduled_for timestamp with time zone
);
ALTER TABLE ONLY invest.agent_verdicts
    ADD CONSTRAINT agent_verdicts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.deposit_requests
    ADD CONSTRAINT deposit_requests_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.deposit_requests
    ADD CONSTRAINT deposit_requests_reference_code_key UNIQUE (reference_code);
ALTER TABLE ONLY invest.executions
    ADD CONSTRAINT executions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.ledger_entries
    ADD CONSTRAINT ledger_entries_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.ledger_transactions
    ADD CONSTRAINT ledger_transactions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.ledger_transactions
    ADD CONSTRAINT ledger_transactions_reference_code_key UNIQUE (reference_code);
ALTER TABLE ONLY invest.market_context
    ADD CONSTRAINT market_context_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.market_data_pti
    ADD CONSTRAINT market_data_pti_pkey PRIMARY KEY (symbol, timeframe, ts, revision);
ALTER TABLE ONLY invest.market_data_pti
    ADD CONSTRAINT market_data_pti_symbol_timeframe_ts_key UNIQUE (symbol, timeframe, ts);
ALTER TABLE ONLY invest.orders
    ADD CONSTRAINT orders_client_order_id_key UNIQUE (client_order_id);
ALTER TABLE ONLY invest.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.profit_take_requests
    ADD CONSTRAINT profit_take_requests_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.risk_limits
    ADD CONSTRAINT risk_limits_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.shadow_ledger
    ADD CONSTRAINT shadow_ledger_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.system_settings
    ADD CONSTRAINT system_settings_pkey PRIMARY KEY (key);
ALTER TABLE ONLY invest.trade_opportunities
    ADD CONSTRAINT trade_opportunities_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.trade_watchlists
    ADD CONSTRAINT trade_watchlists_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.treasury_accounts
    ADD CONSTRAINT treasury_accounts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.treasury_snapshots
    ADD CONSTRAINT treasury_snapshots_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.user_risk_settings
    ADD CONSTRAINT user_risk_settings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.user_risk_settings
    ADD CONSTRAINT user_risk_settings_user_id_key UNIQUE (user_id);
ALTER TABLE ONLY invest.user_subscriptions
    ADD CONSTRAINT user_subscriptions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.user_subscriptions
    ADD CONSTRAINT user_subscriptions_user_id_key UNIQUE (user_id);
ALTER TABLE ONLY invest.user_trades
    ADD CONSTRAINT user_trades_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.wallets
    ADD CONSTRAINT wallets_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.withdrawal_requests
    ADD CONSTRAINT withdrawal_requests_pkey PRIMARY KEY (id);
ALTER TABLE ONLY invest.withdrawal_requests
    ADD CONSTRAINT withdrawal_requests_reference_code_key UNIQUE (reference_code);
CREATE INDEX idx_trade_opportunities_source ON invest.trade_opportunities USING btree (source);
CREATE UNIQUE INDEX idx_watchlist_active ON invest.trade_watchlists USING btree (symbol) WHERE (status = 'WATCHING'::text);
CREATE INDEX market_context_persona_idx ON invest.market_context USING btree (agent_persona, symbol);
CREATE INDEX market_context_symbol_expires_idx ON invest.market_context USING btree (symbol, expires_at DESC);
CREATE UNIQUE INDEX unique_platform_currency_idx ON invest.wallets USING btree (currency) WHERE (is_platform = true);
CREATE UNIQUE INDEX unique_revenue_currency_idx ON invest.wallets USING btree (currency) WHERE (is_revenue = true);
CREATE UNIQUE INDEX unique_user_currency_idx ON invest.wallets USING btree (user_id, currency) WHERE (is_platform = false);
CREATE TRIGGER on_signal_execute AFTER INSERT OR UPDATE ON invest.trade_opportunities FOR EACH ROW EXECUTE FUNCTION invest.trigger_trade_executor();
CREATE TRIGGER on_signal_generated AFTER INSERT ON invest.trade_opportunities FOR EACH ROW EXECUTE FUNCTION invest.trigger_telegram_broadcast();
CREATE TRIGGER on_signal_rejected AFTER UPDATE ON invest.trade_opportunities FOR EACH ROW EXECUTE FUNCTION invest.handle_rejected_signal();
CREATE TRIGGER on_user_trade_inserted AFTER INSERT ON invest.user_trades FOR EACH ROW EXECUTE FUNCTION invest.trigger_telegram_broadcast();
CREATE TRIGGER trg_allocate_virtual_pnl AFTER UPDATE ON invest.user_trades FOR EACH ROW EXECUTE FUNCTION invest.allocate_virtual_pnl();
CREATE TRIGGER update_deposit_requests_timestamp BEFORE UPDATE ON invest.deposit_requests FOR EACH ROW EXECUTE FUNCTION invest.update_wallet_updated_at();
CREATE TRIGGER update_wallets_timestamp BEFORE UPDATE ON invest.wallets FOR EACH ROW EXECUTE FUNCTION invest.update_wallet_updated_at();
CREATE TRIGGER update_withdrawal_requests_timestamp BEFORE UPDATE ON invest.withdrawal_requests FOR EACH ROW EXECUTE FUNCTION invest.update_wallet_updated_at();
ALTER TABLE ONLY invest.agent_verdicts
    ADD CONSTRAINT agent_verdicts_opportunity_id_fkey FOREIGN KEY (opportunity_id) REFERENCES invest.trade_opportunities(id) ON DELETE SET NULL;
ALTER TABLE ONLY invest.deposit_requests
    ADD CONSTRAINT deposit_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.deposit_requests
    ADD CONSTRAINT deposit_requests_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES invest.wallets(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.executions
    ADD CONSTRAINT executions_order_id_fkey FOREIGN KEY (order_id) REFERENCES invest.orders(id);
ALTER TABLE ONLY invest.executions
    ADD CONSTRAINT executions_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.ledger_entries
    ADD CONSTRAINT ledger_entries_transaction_id_fkey FOREIGN KEY (transaction_id) REFERENCES invest.ledger_transactions(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.ledger_entries
    ADD CONSTRAINT ledger_entries_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES invest.wallets(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.user_risk_settings
    ADD CONSTRAINT user_risk_settings_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.user_subscriptions
    ADD CONSTRAINT user_subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.user_trades
    ADD CONSTRAINT user_trades_opportunity_id_fkey FOREIGN KEY (opportunity_id) REFERENCES invest.trade_opportunities(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.user_trades
    ADD CONSTRAINT user_trades_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.users
    ADD CONSTRAINT users_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.wallets
    ADD CONSTRAINT wallets_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.withdrawal_requests
    ADD CONSTRAINT withdrawal_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ONLY invest.withdrawal_requests
    ADD CONSTRAINT withdrawal_requests_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES invest.wallets(id) ON DELETE CASCADE;
CREATE POLICY "Admins can insert opportunities" ON invest.trade_opportunities FOR INSERT TO authenticated WITH CHECK ((EXISTS ( SELECT 1
   FROM invest.user_risk_settings
  WHERE ((user_risk_settings.user_id = auth.uid()) AND (user_risk_settings.is_admin = true)))));
CREATE POLICY "Admins can manage treasury accounts" ON invest.treasury_accounts TO authenticated USING (((auth.jwt() ->> 'role'::text) = 'admin'::text));
CREATE POLICY "Admins can update deposit requests" ON invest.deposit_requests FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM invest.users
  WHERE ((users.id = auth.uid()) AND (users.is_admin = true)))));
CREATE POLICY "Admins can update opportunities" ON invest.trade_opportunities FOR UPDATE TO authenticated USING ((EXISTS ( SELECT 1
   FROM invest.user_risk_settings
  WHERE ((user_risk_settings.user_id = auth.uid()) AND (user_risk_settings.is_admin = true))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM invest.user_risk_settings
  WHERE ((user_risk_settings.user_id = auth.uid()) AND (user_risk_settings.is_admin = true)))));
CREATE POLICY "Admins can view agent verdicts" ON invest.agent_verdicts FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM invest.user_risk_settings
  WHERE ((user_risk_settings.user_id = auth.uid()) AND (user_risk_settings.is_admin = true)))));
CREATE POLICY "Admins can view all deposit requests" ON invest.deposit_requests FOR SELECT TO authenticated USING ((EXISTS ( SELECT 1
   FROM invest.users
  WHERE ((users.id = auth.uid()) AND (users.is_admin = true)))));
CREATE POLICY "Admins can view treasury snapshots" ON invest.treasury_snapshots FOR SELECT TO authenticated USING (((auth.jwt() ->> 'role'::text) = 'admin'::text));
CREATE POLICY "Allow insert for admins" ON invest.system_settings FOR INSERT WITH CHECK ((auth.uid() IN ( SELECT users.id
   FROM invest.users
  WHERE (users.is_admin = true))));
CREATE POLICY "Allow read for all" ON invest.system_settings FOR SELECT USING (true);
CREATE POLICY "Allow update for admins" ON invest.system_settings FOR UPDATE USING ((auth.uid() IN ( SELECT users.id
   FROM invest.users
  WHERE (users.is_admin = true))));
CREATE POLICY "Authenticated users can read context" ON invest.market_context FOR SELECT TO authenticated USING (true);
CREATE POLICY "Enable all for service role" ON invest.market_context USING (true) WITH CHECK (true);
CREATE POLICY "Enable insert for service role" ON invest.trade_watchlists FOR INSERT WITH CHECK (true);
CREATE POLICY "Enable read access for all users" ON invest.trade_watchlists FOR SELECT USING (true);
CREATE POLICY "Enable update for service role" ON invest.trade_watchlists FOR UPDATE USING (true);
CREATE POLICY "Service role full access" ON invest.market_context TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "Users can create deposit requests" ON invest.deposit_requests FOR INSERT TO authenticated WITH CHECK ((auth.uid() = user_id));
CREATE POLICY "Users can create withdrawal requests" ON invest.withdrawal_requests FOR INSERT TO authenticated WITH CHECK ((auth.uid() = user_id));
CREATE POLICY "Users can manage their own risk settings" ON invest.user_risk_settings TO authenticated USING ((auth.uid() = user_id)) WITH CHECK ((auth.uid() = user_id));
CREATE POLICY "Users can view opportunities" ON invest.trade_opportunities FOR SELECT TO authenticated USING (true);
CREATE POLICY "Users can view their own deposit requests" ON invest.deposit_requests FOR SELECT TO authenticated USING ((auth.uid() = user_id));
CREATE POLICY "Users can view their own executions" ON invest.executions FOR SELECT TO authenticated USING ((auth.uid() = user_id));
CREATE POLICY "Users can view their own ledger entries" ON invest.ledger_entries FOR SELECT TO authenticated USING ((wallet_id IN ( SELECT wallets.id
   FROM invest.wallets
  WHERE (wallets.user_id = auth.uid()))));
CREATE POLICY "Users can view their own ledger transactions" ON invest.ledger_transactions FOR SELECT TO authenticated USING ((id IN ( SELECT ledger_entries.transaction_id
   FROM invest.ledger_entries
  WHERE (ledger_entries.wallet_id IN ( SELECT wallets.id
           FROM invest.wallets
          WHERE (wallets.user_id = auth.uid()))))));
CREATE POLICY "Users can view their own subscription status" ON invest.user_subscriptions FOR SELECT TO authenticated USING ((auth.uid() = user_id));
CREATE POLICY "Users can view their own trades" ON invest.user_trades FOR SELECT TO authenticated USING ((auth.uid() = user_id));
CREATE POLICY "Users can view their own wallets" ON invest.wallets FOR SELECT TO authenticated USING ((auth.uid() = user_id));
CREATE POLICY "Users can view their own withdrawal requests" ON invest.withdrawal_requests FOR SELECT TO authenticated USING ((auth.uid() = user_id));
ALTER TABLE invest.agent_verdicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.deposit_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.ledger_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.market_context ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.market_data_pti ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.profit_take_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.risk_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.shadow_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.system_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.trade_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.trade_watchlists ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.treasury_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.treasury_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.user_risk_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.user_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.user_trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE invest.withdrawal_requests ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA invest TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA invest TO anon, authenticated, service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA invest TO anon, authenticated, service_role;
-- invest.users had no RLS while granted to anon/authenticated: lock it to own-row reads (writes via service role / SECURITY DEFINER).
ALTER TABLE invest.users ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users can view their own row" ON invest.users FOR SELECT TO authenticated USING (auth.uid() = id);


-- ─── Functions: pin search_path so nothing resolves into another app's public schema ───
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'invest'::regnamespace LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = invest, extensions, pg_temp', f);
  END LOOP;
END $$;


-- Existing accounts (e.g. created on the Institute site) join RaineInvest on first login.
CREATE FUNCTION invest.ensure_user() RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  INSERT INTO invest.users (id, email, is_admin)
  SELECT u.id, u.email, false FROM auth.users u WHERE u.id = auth.uid()
  ON CONFLICT (id) DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION invest.ensure_user() FROM public, anon;
GRANT EXECUTE ON FUNCTION invest.ensure_user() TO authenticated, service_role;

-- Day-0 welcome email fires for RaineInvest users only.
CREATE TRIGGER invest_on_user_created_email
  AFTER INSERT ON invest.users
  FOR EACH ROW EXECUTE FUNCTION invest.trigger_email_onboarding();

-- SRE probe used by agent-sre (pg_net responses from the last hour).
CREATE FUNCTION invest.check_http_response_errors()
  RETURNS TABLE(id bigint, status_code integer, content text, error_msg text, created timestamptz)
  LANGUAGE sql SECURITY DEFINER SET search_path = invest, pg_temp AS $$
  SELECT r.id, r.status_code, left(r.content::text, 500), r.error_msg, r.created
  FROM net._http_response r
  WHERE r.created >= now() - interval '1 hour'
    AND (r.status_code >= 400 OR r.error_msg IS NOT NULL)
  ORDER BY r.created DESC LIMIT 50
$$;
REVOKE ALL ON FUNCTION invest.check_http_response_errors() FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION invest.check_http_response_errors() TO service_role;

-- ─── API access (PostgREST): also add "invest" to Settings → API → Exposed schemas ───
GRANT ALL ON ALL SEQUENCES IN SCHEMA invest TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA invest GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA invest GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA invest GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;

-- ─── Seed ───
INSERT INTO invest.system_settings (key, value) VALUES ('auto_trading_enabled', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;
