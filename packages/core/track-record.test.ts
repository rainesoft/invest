import { test } from 'node:test';
import assert from 'node:assert/strict';

import { formatR, MIN_SCORED_FOR_JUDGEMENT, summarizeTrackRecord } from './track-record.ts';

test('summarizeTrackRecord counts wins, losses, unfilled and open signals', () => {
  const s = summarizeTrackRecord([
    { status: 'LOST', r_multiple: '-1.069', published_at: '2026-12-18T07:00:00Z' },
    { status: 'WON', r_multiple: 2.5, published_at: '2026-12-19T07:00:00Z' },
    { status: 'LOST', r_multiple: '-0.027', published_at: '2026-12-18T09:00:00Z' },
    { status: 'EXPIRED', r_multiple: null, published_at: '2026-12-17T07:00:00Z' },
    { status: 'APPROVED', r_multiple: null, published_at: '2026-12-20T07:00:00Z' },
  ]);
  assert.equal(s.published, 5);
  assert.equal(s.scored, 3);
  assert.equal(s.wins, 1);
  assert.equal(s.losses, 2);
  assert.equal(s.notFilled, 1);
  assert.equal(s.open, 1);
  assert.equal(s.totalR, 1.4);
  assert.equal(s.averageR, 0.47);
  assert.equal(s.since, '2026-12-17T07:00:00Z');
  assert.equal(s.enoughToJudge, false);
});

test('summarizeTrackRecord with nothing scored, and the judgement threshold', () => {
  const empty = summarizeTrackRecord([]);
  assert.equal(empty.averageR, null);
  assert.equal(empty.since, null);
  const many = summarizeTrackRecord(
    Array.from({ length: MIN_SCORED_FOR_JUDGEMENT }, () => ({ status: 'LOST', r_multiple: -1, published_at: '2026-12-18T00:00:00Z' })),
  );
  assert.equal(many.enoughToJudge, true);
});

test('formatR signs and rounds', () => {
  assert.equal(formatR(1.254), '+1.25R');
  assert.equal(formatR(-2.27), '-2.27R');
  assert.equal(formatR(-0.001), '0.00R');
});
