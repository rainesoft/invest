import test from 'node:test';
import assert from 'node:assert/strict';
import {
  couponRequestSchema,
  depositApprovalSchema,
  depositRequestSchema,
  describeZodError,
  hasAtMostTwoDecimals,
  MAX_AMOUNT_BY_CURRENCY,
  planPriceUsdSchema,
  researchRequestSchema,
  settingsActionSchema,
  settingsUpdateSchema,
  toMinorUnits,
  usdGhsRateResponseSchema,
  usdToMinorUnits,
  withdrawalRequestSchema,
} from '../lib/validation.ts';

const WALLET_ID = '3f0c1d2e-4b5a-4c6d-8e7f-9a0b1c2d3e4f';
const validWithdrawal = {
  amount: 150.25,
  currency: 'USD',
  walletId: WALLET_ID,
  destination: { recipient_code: 'RCP_abc123XYZ' },
};

test('hasAtMostTwoDecimals', () => {
  for (const ok of [1, 0.01, 10.5, 99.99, 1000000]) assert.equal(hasAtMostTwoDecimals(ok), true, String(ok));
  for (const bad of [0.001, 1.005, 1e-7, -1, NaN, Infinity]) assert.equal(hasAtMostTwoDecimals(bad), false, String(bad));
});

test('deposit: accepts a normal amount', () => {
  const r = depositRequestSchema.safeParse({ amount: 100.5, currency: 'GHS' });
  assert.equal(r.success, true);
});

test('deposit: rejects non-positive, non-finite, non-numeric and over-precise amounts', () => {
  for (const amount of [0, -5, NaN, Infinity, -Infinity, '100', null, undefined, 10.123, 1e-7]) {
    const r = depositRequestSchema.safeParse({ amount, currency: 'USD' });
    assert.equal(r.success, false, `amount ${String(amount)} should be rejected`);
  }
});

test('deposit: rejects unknown currency', () => {
  for (const currency of ['EUR', 'usd', '', undefined]) {
    assert.equal(depositRequestSchema.safeParse({ amount: 10, currency }).success, false, String(currency));
  }
});

test('deposit: enforces the per-currency ceiling', () => {
  assert.equal(depositRequestSchema.safeParse({ amount: MAX_AMOUNT_BY_CURRENCY.USD, currency: 'USD' }).success, true);
  const over = depositRequestSchema.safeParse({ amount: MAX_AMOUNT_BY_CURRENCY.USD + 1, currency: 'USD' });
  assert.equal(over.success, false);
  if (!over.success) assert.match(describeZodError(over.error), /^amount: /);
  // A big NGN amount is fine where the same number in USD is not.
  assert.equal(depositRequestSchema.safeParse({ amount: 5_000_000, currency: 'NGN' }).success, true);
  assert.equal(depositRequestSchema.safeParse({ amount: 5_000_000, currency: 'USD' }).success, false);
});

test('withdraw: accepts a valid request', () => {
  const r = withdrawalRequestSchema.safeParse(validWithdrawal);
  assert.equal(r.success, true);
});

test('withdraw: rejects bad walletId / destination / amount', () => {
  const cases: Record<string, unknown>[] = [
    { ...validWithdrawal, walletId: 'not-a-uuid' },
    { ...validWithdrawal, walletId: undefined },
    { ...validWithdrawal, destination: undefined },
    { ...validWithdrawal, destination: 'RCP_abc' },
    { ...validWithdrawal, destination: { recipient_code: '' } },
    { ...validWithdrawal, destination: { recipient_code: 'acct-123' } },
    { ...validWithdrawal, destination: { recipient_code: 'RCP_abc', bank_account: '000' } },
    { ...validWithdrawal, amount: -1 },
    { ...validWithdrawal, amount: 0 },
    { ...validWithdrawal, amount: 1.001 },
    { ...validWithdrawal, currency: 'BTC' },
  ];
  for (const c of cases) {
    assert.equal(withdrawalRequestSchema.safeParse(c).success, false, JSON.stringify(c));
  }
});

test('withdraw: strips unknown top-level keys (no mass assignment)', () => {
  const r = withdrawalRequestSchema.safeParse({ ...validWithdrawal, user_id: 'someone-else' });
  assert.equal(r.success, true);
  if (r.success) assert.equal('user_id' in r.data, false);
});

test('settings: coerces numeric strings and validates ranges', () => {
  const r = settingsUpdateSchema.safeParse({ risk_per_trade_pct: '0.02', max_spread_points: 30 });
  assert.equal(r.success, true);
  if (r.success) {
    assert.equal(r.data.risk_per_trade_pct, 0.02);
    assert.equal(r.data.max_spread_points, 30);
  }
  for (const bad of [{ risk_per_trade_pct: 0.5 }, { max_drawdown_pct: 'abc' }, { portfolio_capital: Infinity }, { max_volume_per_trade: 0 }]) {
    assert.equal(settingsUpdateSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test('settings: active_broker must be a known broker', () => {
  assert.equal(settingsUpdateSchema.safeParse({ active_broker: 'MT5_VPS' }).success, true);
  assert.equal(settingsUpdateSchema.safeParse({ active_broker: 'EVIL' }).success, false);
});

test('settings: privileged / server-managed fields are stripped', () => {
  const r = settingsUpdateSchema.safeParse({
    high_water_mark_equity: 12345,
    is_admin: true,
    is_master_account: true,
    telegram_chat_id: '12345',
    meta_api_token: 'x',
    user_id: WALLET_ID,
    auto_trade_enabled: true,
  });
  assert.equal(r.success, true);
  // Dropped fields may surface as undefined keys; the route skips undefined values.
  if (r.success) assert.deepEqual(JSON.parse(JSON.stringify(r.data)), { auto_trade_enabled: true });
});

test('settings: high_water_mark_equity is only forwarded as a reset to 0', () => {
  const reset = settingsUpdateSchema.safeParse({ high_water_mark_equity: 0 });
  assert.equal(reset.success, true);
  if (reset.success) assert.deepEqual(reset.data, { high_water_mark_equity: 0 });

  const raise = settingsUpdateSchema.safeParse({ high_water_mark_equity: 99999 });
  assert.equal(raise.success, true);
  if (raise.success) assert.equal(raise.data.high_water_mark_equity, undefined);
});

test('settings: empty secret strings mean "unchanged"', () => {
  const r = settingsUpdateSchema.safeParse({ alpaca_key: '', alpaca_secret: '   ' });
  assert.equal(r.success, true);
  if (r.success) {
    assert.equal(r.data.alpaca_key, undefined);
    assert.equal(r.data.alpaca_secret, undefined);
  }
});

test('settings: tiers must be known values', () => {
  assert.equal(settingsUpdateSchema.safeParse({ auto_trade_tiers: ['S-Tier', 'A-Tier'] }).success, true);
  assert.equal(settingsUpdateSchema.safeParse({ auto_trade_tiers: ['Z-Tier'] }).success, false);
});

test('settings actions', () => {
  assert.equal(settingsActionSchema.safeParse({ action: 'disconnect_telegram' }).success, true);
  assert.equal(settingsActionSchema.safeParse({ action: 'set_admin' }).success, false);
});

test('coupon: normalises and rejects junk', () => {
  const r = couponRequestSchema.safeParse({ couponCode: '  promo-2026 ' });
  assert.equal(r.success, true);
  if (r.success) assert.equal(r.data.couponCode, 'PROMO-2026');
  for (const couponCode of ['', '   ', 'a b', "x'; drop table", 'x'.repeat(65), 42]) {
    assert.equal(couponRequestSchema.safeParse({ couponCode }).success, false, String(couponCode));
  }
});

test('pricing helpers', () => {
  assert.equal(toMinorUnits(19.99), 1999);
  assert.equal(toMinorUnits(0.29), 29);
  assert.equal(usdToMinorUnits(19, 15.5), 29450);
  assert.throws(() => usdToMinorUnits(19, 0));
  assert.throws(() => usdToMinorUnits(-1, 15));
  assert.throws(() => usdToMinorUnits(19, NaN));
  assert.equal(planPriceUsdSchema.parse('19'), 19);
  assert.equal(planPriceUsdSchema.safeParse('abc').success, false);
  assert.equal(planPriceUsdSchema.safeParse('0').success, false);
});

test('exchange-rate response validation', () => {
  assert.equal(usdGhsRateResponseSchema.safeParse({ rates: { GHS: 15.2 } }).success, true);
  for (const body of [{}, { rates: {} }, { rates: { GHS: 0 } }, { rates: { GHS: '15' } }, { rates: { GHS: 1e9 } }]) {
    assert.equal(usdGhsRateResponseSchema.safeParse(body).success, false, JSON.stringify(body));
  }
});

test('admin / ops schemas', () => {
  assert.equal(depositApprovalSchema.safeParse({ requestId: WALLET_ID }).success, true);
  assert.equal(depositApprovalSchema.safeParse({ requestId: '1 or 1=1' }).success, false);
  assert.equal(researchRequestSchema.safeParse({ symbol: 'EURUSD', timeframe: '4h' }).success, true);
  assert.equal(researchRequestSchema.safeParse({ symbol: 'EUR&USD' }).success, false);
  assert.equal(researchRequestSchema.safeParse({}).success, false);
});
