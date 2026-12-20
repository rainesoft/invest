-- invest_20: keep raine-news shadow rows out of what signed-in users can read.
--
-- The managed news analyst (raine-news, Claude Managed Agents) writes its
-- assessments to invest.market_context with agent_persona 'NEWS_ANALYST_SHADOW'
-- for comparison with agent-news (MACRO_SCOUT). They are never live context.
-- Every edge-function reader filters by persona (or by a macro_bias the shadow
-- rows cannot have); this policy makes sure signed-in customers cannot read
-- them through the API either. The service role bypasses RLS, so the
-- comparison queries and news-mcp are unaffected. Touches the invest schema only.

DROP POLICY IF EXISTS "Authenticated users can read context" ON invest.market_context;
CREATE POLICY "Authenticated users can read context" ON invest.market_context
  FOR SELECT TO authenticated
  USING (agent_persona <> 'NEWS_ANALYST_SHADOW');
