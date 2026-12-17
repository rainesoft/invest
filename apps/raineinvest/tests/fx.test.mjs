// Run with Node 22.18 or later (type stripping): node --test tests/fx.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chargeAmountMinor, chargeRate, fxMarginFraction, paystackChargeCurrency } from '../lib/fx.ts';

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function mockFetch(response) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => response;
  return () => { globalThis.fetch = original; };
}

test('charge amount is in pesewas, rounded', () => {
  assert.equal(chargeAmountMinor(10, 15.4321), 15432);
  assert.equal(chargeAmountMinor(0.01, 15.5), 16);
});

test('charge currency defaults to GHS', () =>
  withEnv({ PAYSTACK_CHARGE_CURRENCY: undefined }, () => {
    assert.equal(paystackChargeCurrency(), 'GHS');
  }));

test('margin defaults to 0 and refuses silly values', () =>
  withEnv({ FX_MARGIN_PCT: undefined }, async () => {
    assert.equal(fxMarginFraction(), 0);
    await withEnv({ FX_MARGIN_PCT: '0.5' }, () => assert.throws(fxMarginFraction));
    await withEnv({ FX_MARGIN_PCT: 'abc' }, () => assert.throws(fxMarginFraction));
  }));

test('same currency needs no rate', async () => {
  assert.equal(await chargeRate('GHS', 'GHS'), 1);
});

test('live rate plus margin', () =>
  withEnv({ FX_MARGIN_PCT: '0.02' }, async () => {
    const restore = mockFetch({ ok: true, json: async () => ({ rates: { GHS: 15 } }) });
    try {
      assert.equal(await chargeRate('USD', 'GHS'), 15 * 1.02);
    } finally {
      restore();
    }
  }));

test('no rate means no deposit', async () => {
  for (const response of [
    { ok: false, status: 503, json: async () => ({}) },
    { ok: true, json: async () => ({ rates: {} }) },
    { ok: true, json: async () => ({ rates: { GHS: 0 } }) },
  ]) {
    const restore = mockFetch(response);
    try {
      await assert.rejects(chargeRate('USD', 'GHS'));
    } finally {
      restore();
    }
  }
});
