-- Read-only: compare raine-news (NEWS_ANALYST_SHADOW) with agent-news (MACRO_SCOUT)
-- against what price did next. Run in the Supabase SQL editor; it only SELECTs.
--
-- For every shadow assessment whose horizon has passed:
--   * the MACRO_SCOUT bias that was live for the same symbol at the same moment
--     (no live MACRO_SCOUT row counts as NEUTRAL: agent-news had no view),
--   * the close at the assessment time and at the end of the shadow's horizon
--     (market_data_pti, first revision, the timeframe in params),
--   * the realised direction: BULLISH / BEARISH when the move beats flat_move, else NEUTRAL.
-- Both agents are scored on the same window, so the comparison is like for like.
-- Promotion criterion (managed-agents/README.md): at least 4 weeks of rows, and the
-- shadow's directional hit rate and overall accuracy both beat MACRO_SCOUT's.

WITH params AS (
  SELECT '30m'::text AS tf,                     -- a timeframe market_data_pti holds for these symbols
         now() - interval '28 days' AS since,
         0.0005::numeric AS flat_move           -- 0.05%: smaller moves count as NEUTRAL; tune per asset class
),
shadow AS (
  SELECT mc.id, mc.symbol, mc.created_at, mc.macro_bias AS shadow_bias,
         (mc.key_levels->>'confidence')::numeric AS shadow_confidence,
         COALESCE((mc.key_levels->>'horizon_hours')::int, 4) AS horizon_hours,
         mc.key_levels->>'requested_bias' AS shadow_requested_bias,
         mc.key_levels->>'forced_neutral_reason' AS forced_neutral_reason
  FROM invest.market_context mc, params
  WHERE mc.agent_persona = 'NEWS_ANALYST_SHADOW'
    AND mc.created_at >= params.since
    AND mc.expires_at < now()
),
paired AS (
  SELECT s.*, COALESCE(scout.macro_bias, 'NEUTRAL') AS scout_bias, scout.macro_bias IS NOT NULL AS scout_had_view
  FROM shadow s
  LEFT JOIN LATERAL (
    SELECT m.macro_bias
    FROM invest.market_context m
    WHERE m.agent_persona = 'MACRO_SCOUT'
      AND m.symbol = s.symbol
      AND m.macro_bias IN ('BULLISH', 'BEARISH', 'NEUTRAL')
      AND m.created_at <= s.created_at
      AND m.expires_at > s.created_at
    ORDER BY m.created_at DESC
    LIMIT 1
  ) scout ON true
),
priced AS (
  SELECT p.*, b0.c AS px_start, b1.c AS px_end, b1.ts AS px_end_ts
  FROM paired p
  CROSS JOIN params
  LEFT JOIN LATERAL (
    SELECT d.c FROM invest.market_data_pti d
    WHERE d.symbol = p.symbol AND d.timeframe = params.tf AND d.revision = 0
      AND d.ts <= p.created_at AND d.ts > p.created_at - interval '2 hours'
    ORDER BY d.ts DESC LIMIT 1
  ) b0 ON true
  LEFT JOIN LATERAL (
    SELECT d.c, d.ts FROM invest.market_data_pti d
    WHERE d.symbol = p.symbol AND d.timeframe = params.tf AND d.revision = 0
      AND d.ts > p.created_at
      AND d.ts <= p.created_at + make_interval(hours => p.horizon_hours)
    ORDER BY d.ts DESC LIMIT 1
  ) b1 ON true
),
scored AS (
  SELECT q.*,
         (q.px_end - q.px_start) / NULLIF(q.px_start, 0) AS move,
         CASE WHEN (q.px_end - q.px_start) / NULLIF(q.px_start, 0) >  params.flat_move THEN 'BULLISH'
              WHEN (q.px_end - q.px_start) / NULLIF(q.px_start, 0) < -params.flat_move THEN 'BEARISH'
              ELSE 'NEUTRAL' END AS realised
  FROM priced q, params
  WHERE q.px_start IS NOT NULL AND q.px_end IS NOT NULL
)

-- 1) Per symbol (change the final SELECT to `SELECT * FROM scored ORDER BY created_at`
--    for the per-hour detail).
SELECT symbol,
       count(*)                                                                  AS assessments,
       count(*) FILTER (WHERE shadow_bias <> 'NEUTRAL')                          AS shadow_directional,
       round(avg((shadow_bias = realised)::int) FILTER (WHERE shadow_bias <> 'NEUTRAL'), 3) AS shadow_directional_hit_rate,
       count(*) FILTER (WHERE scout_bias <> 'NEUTRAL')                           AS scout_directional,
       round(avg((scout_bias = realised)::int) FILTER (WHERE scout_bias <> 'NEUTRAL'), 3)   AS scout_directional_hit_rate,
       round(avg((shadow_bias = realised)::int), 3)                              AS shadow_accuracy,
       round(avg((scout_bias = realised)::int), 3)                               AS scout_accuracy,
       count(*) FILTER (WHERE forced_neutral_reason IS NOT NULL)                 AS shadow_forced_neutral,
       -- Signed move in the direction each agent called (NEUTRAL = 0): positive is good.
       round(avg(move * CASE shadow_bias WHEN 'BULLISH' THEN 1 WHEN 'BEARISH' THEN -1 ELSE 0 END) * 10000, 2) AS shadow_avg_signed_bp,
       round(avg(move * CASE scout_bias  WHEN 'BULLISH' THEN 1 WHEN 'BEARISH' THEN -1 ELSE 0 END) * 10000, 2) AS scout_avg_signed_bp,
       min(created_at) AS first_at, max(created_at) AS last_at
FROM scored
GROUP BY symbol
ORDER BY symbol;
