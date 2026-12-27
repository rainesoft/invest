-- Candidate features (27 Dec 2026): what the agent saw when it produced a signal, written by
-- agent-day and agent-swing (packages/strategy/candidate-features.ts). The edge model
-- (packages/strategy/edge-model.ts) fits win probability on these once enough rows are scored.
-- Nullable, no default: older rows stay null. invest schema only.
alter table invest.trade_opportunities
  add column if not exists features_json jsonb;

comment on column invest.trade_opportunities.features_json is
  'Candidate features at signal time (packages/strategy/candidate-features.ts, versioned by v). Used by the edge model.';
