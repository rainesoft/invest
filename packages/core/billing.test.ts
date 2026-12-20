import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chargeOutcome, nextBillingDate, renewalReference } from './billing.ts';

test('renewalReference names the period by its due date', () => {
  assert.equal(renewalReference('abc', '2027-01-01T06:00:00Z'), 'SUB-abc-20270101');
  // Two periods in one calendar month get different references.
  assert.notEqual(
    renewalReference('abc', '2027-01-01T06:00:00Z'),
    renewalReference('abc', '2027-01-31T06:00:00Z'),
  );
  // A retry for the same period reuses the reference.
  assert.equal(
    renewalReference('abc', '2027-01-31T06:00:00Z'),
    renewalReference('abc', '2027-01-31T23:59:00Z'),
  );
  assert.throws(() => renewalReference('abc', 'not a date'));
});

test('nextBillingDate keeps the billing day, or restarts when long overdue', () => {
  const now = new Date('2027-01-01T06:17:00Z');
  assert.equal(nextBillingDate('2027-01-01T00:00:00Z', now), '2027-01-31T00:00:00.000Z');
  // Overdue by more than a period: a fresh period from now, not an immediate second charge.
  assert.equal(nextBillingDate('2026-11-01T00:00:00Z', now), '2027-01-31T06:17:00.000Z');
});

test('chargeOutcome only fails on a definite failure', () => {
  assert.equal(chargeOutcome('success'), 'paid');
  for (const s of ['failed', 'abandoned', 'reversed', 'FAILED']) assert.equal(chargeOutcome(s), 'failed');
  for (const s of ['pending', 'ongoing', 'send_otp', 'processing', undefined]) assert.equal(chargeOutcome(s), 'pending');
});
