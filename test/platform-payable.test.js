/**
 * test/platform-payable.test.js
 * T4.1/T4.2 平台应付通知：签名验真、品牌反查、同额 no-op、小差校准、大差挂起。
 * 独立文件：require Controller 前 stub 依赖。
 * 运行：node --test test/platform-payable.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const Sign = require('../backend/utils/webhookSign');

const SECRET = 'partner_sec';
const NOW = () => String(Math.floor(Date.now() / 1000));

let existingObligation = null;
const calls = { audit: [], recorded: [], voided: [] };

// stub ThirdPartyPlatform
const platPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platPath] = {
  id: platPath, filename: platPath, loaded: true,
  exports: {
    findByCode: async code => code === 'partner_a'
      ? { code, api_secret: SECRET, api_secret_next: null, owner_tenant_id: 42, status: 1 }
      : null,
  },
};
// stub Ledger
const ledgerPath = require.resolve('../backend/services/PayoutLedgerService');
require.cache[ledgerPath] = {
  id: ledgerPath, filename: ledgerPath, loaded: true,
  exports: {
    getObligationByPoint: async () => existingObligation,
    recordObligation: async p => { calls.recorded.push(p); return { ok: true, id: 1, status: 'payable' }; },
    voidObligation: async p => { calls.voided.push(p); return { ok: true, status: 'void' }; },
    bindObligationIdentity: async () => ({ ok: true }),
    STATUS: { PAYABLE: 'payable' },
  },
};
// stub tenant getTenantConnection（审计写库）
const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({
      getConnection: async () => ({
        execute: async (sql, params) => { calls.audit.push({ sql, params }); return [[], []]; },
        release: () => {},
      }),
    }),
  }),
};

const Controller = require('../backend/controllers/PlatformPayableController');

function makeReq(data, overrides = {}) {
  const body = { event_type: 'order.loading.payable', ...data };
  const rawBody = JSON.stringify(body);
  const ts = NOW(), evt = 'evt_calib_001';
  return {
    params: { platform_code: 'partner_a' },
    body, rawBody,
    headers: {
      'x-timestamp': ts, 'x-event-id': evt,
      'x-signature': Sign.sign(SECRET, ts, evt, rawBody),
    },
    ...overrides,
  };
}
function makeRes() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}
function reset() { calls.audit = []; calls.recorded = []; calls.voided = []; existingObligation = null; }

const base = { biz_ref: 'XY001', point_key: 'XY001-51-order', amount_cents: 1000 };

test('T4.1: 无签名 → 401', async () => {
  reset();
  const req = makeReq(base, { headers: {} });
  const res = makeRes();
  await Controller.receive(req, res);
  assert.equal(res.statusCode, 401);
});

test('T4.1: body 伪造 brand_tenant_id → 400 BRAND_MISMATCH', async () => {
  reset();
  const req = makeReq({ ...base, brand_tenant_id: 999 });
  const res = makeRes();
  await Controller.receive(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'BRAND_MISMATCH');
});

test('T4.1: 无已锁 obligation → 按通知金额补挂，品牌服务端反查', async () => {
  reset();
  const res = makeRes();
  await Controller.receive(makeReq(base), res);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.recorded.length, 1);
  assert.equal(calls.recorded[0].amountCents, 1000);
  assert.equal(calls.recorded[0].brandTenantId, 42, '品牌来自平台 owner_tenant_id');
});

test('T4.2: 同额通知 → no-op 幂等回放', async () => {
  reset();
  existingObligation = { amount_cents: 1000, status: 'payable' };
  const res = makeRes();
  await Controller.receive(makeReq(base), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.calibration, 'NOOP');
  assert.equal(calls.voided.length, 0, '不应 void');
  assert.equal(calls.recorded.length, 0, '不应重挂');
});

test('T4.2: 差额 ≤10% → void + 重挂，写审计', async () => {
  reset();
  existingObligation = { amount_cents: 1000, status: 'payable' };
  const res = makeRes();
  await Controller.receive(makeReq({ ...base, amount_cents: 1050 }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.calibration, 'APPLIED');
  assert.equal(calls.voided.length, 1);
  assert.equal(calls.recorded.length, 1);
  assert.equal(calls.recorded[0].amountCents, 1050);
  assert.ok(calls.audit.some(a => a.params[0] === 'payout.calibration.applied'));
});

test('T4.2: 差额 >10% → 挂起等审批，不动账本', async () => {
  reset();
  existingObligation = { amount_cents: 1000, status: 'payable' };
  const res = makeRes();
  await Controller.receive(makeReq({ ...base, amount_cents: 2000 }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'CALIBRATION_OVER_THRESHOLD');
  assert.equal(calls.voided.length, 0, '超阈值不改账本');
  assert.ok(calls.audit.some(a => a.params[0] === 'payout.calibration.pending'));
});

test('T4.1: 已 paid 的 obligation 不允许校准', async () => {
  reset();
  existingObligation = { amount_cents: 1000, status: 'paid' };
  const res = makeRes();
  await Controller.receive(makeReq({ ...base, amount_cents: 1050 }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'OBLIGATION_NOT_CALIBRATABLE');
});
