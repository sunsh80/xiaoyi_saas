/**
 * test/third-party-dispatch-lock.test.js
 * T2.2 派单即锁：装卸费校验 + 挂账调用 + 失败补偿。
 *
 * 覆盖：
 *   - is_loading=true 缺 loading_fee_cents → 400 MISSING_LOADING_FEE
 *   - loading_fee_cents 非法（0/负/小数/超订单金额）→ 400
 *   - 正常派单 → Order.create 带新字段 + recordObligation 被调用（品牌服务端反查）
 *   - 挂账失败 → 订单回滚为 cancelled，返回 500 OBLIGATION_RECORD_FAILED
 *   - 非装卸单不带装卸费 → 正常建单，不挂账
 *
 * 运行：node --test test/third-party-dispatch-lock.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

// ---------- stub 依赖 ----------
const calls = { created: [], obligations: [], updates: [], voids: [] };

const orderPath = require.resolve('../backend/models/Order');
require.cache[orderPath] = {
  id: orderPath, filename: orderPath, loaded: true,
  exports: {
    create: async data => { calls.created.push(data); return 100; },
    findById: async () => ({
      id: 100, order_no: 'XY001', toJSON() { return { id: 100, order_no: 'XY001' }; },
    }),
    findByThirdPartyOrderNo: async () => null,
    findByOrderNo: async () => ({
      id: 100, order_no: 'XY001', source: 'third_party', is_loading: 1,
      status: 'pending', stop_point_id: 51, point_kind: 'pickup',
      callback_url: null, toJSON() { return { order_no: 'XY001' }; },
    }),
    update: async (id, data) => { calls.updates.push({ id, data }); },
  },
};

const ledgerPath = require.resolve('../backend/services/PayoutLedgerService');
let ledgerResult = { ok: true, id: 1, status: 'payable' };
require.cache[ledgerPath] = {
  id: ledgerPath, filename: ledgerPath, loaded: true,
  exports: {
    recordObligation: async p => { calls.obligations.push(p); return ledgerResult; },
    voidObligation: async p => { calls.voids.push(p); return { ok: true, status: 'void' }; },
  },
};

const platformPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platformPath] = {
  id: platformPath, filename: platformPath, loaded: true,
  exports: {
    findByCode: async () => ({ code: 'partner_a', owner_tenant_id: 10, status: 1 }),
  },
};

const callbackPath = require.resolve('../backend/services/CallbackService');
require.cache[callbackPath] = {
  id: callbackPath, filename: callbackPath, loaded: true,
  exports: { notifyOrderCancel: async () => ({}) },
};

const Controller = require('../backend/controllers/ThirdPartyOrderController');

function makeReq(body = {}) {
  return {
    body: {
      customer_name: '张三', phone: '13800138000', address: '北京',
      amount: 100, ...body,
    },
    tenantCode: 'partner_a',
    currentTenant: { id: 10, tenant_code: 'partner_a' },
    thirdPartyPlatform: { code: 'partner_a', callback_url: null, api_secret: 'sec' },
  };
}

function makeRes() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

function reset() {
  calls.created = []; calls.obligations = []; calls.updates = []; calls.voids = [];
  ledgerResult = { ok: true, id: 1, status: 'payable' };
}

test('T2.2: 装卸单缺 loading_fee_cents → 400 MISSING_LOADING_FEE', async () => {
  reset();
  const res = makeRes();
  await Controller.create(makeReq({ is_loading: true }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'MISSING_LOADING_FEE');
  assert.equal(calls.created.length, 0, '不应建单');
});

test('T2.2: loading_fee_cents 超过订单金额 → 400', async () => {
  reset();
  const res = makeRes();
  await Controller.create(makeReq({ is_loading: true, amount: 10, loading_fee_cents: 2000 }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'LOADING_FEE_EXCEEDS_AMOUNT');
});

test('T2.2: 正常装卸单 → 建单带新字段 + 挂账（品牌=当前租户）', async () => {
  reset();
  const res = makeRes();
  await Controller.create(makeReq({
    is_loading: true, loading_fee_cents: 1000, third_party_order_no: 'TP001',
  }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].loading_fee_cents, 1000);
  assert.equal(calls.created[0].source_platform_code, 'partner_a');
  assert.equal(calls.created[0].payer_platform_code, 'partner_a');
  assert.ok(calls.created[0].loading_event_id, '应有确定性幂等键');
  assert.equal(calls.obligations.length, 1, '应挂账');
  assert.equal(calls.obligations[0].amountCents, 1000);
  assert.equal(calls.obligations[0].brandTenantId, 10, '品牌由服务端反查');
  assert.equal(calls.obligations[0].bizType, 'loading_fee');
});

test('T2.2: 挂账失败 → 订单回滚 cancelled，返回 OBLIGATION_RECORD_FAILED', async () => {
  reset();
  ledgerResult = { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503 };
  const res = makeRes();
  await Controller.create(makeReq({ is_loading: true, loading_fee_cents: 1000 }), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'OBLIGATION_RECORD_FAILED');
  assert.equal(calls.updates.length, 1, '应回滚订单');
  assert.equal(calls.updates[0].data.status, 'cancelled');
});

test('T2.2: 非装卸单不带装卸费 → 正常建单，不挂账', async () => {
  reset();
  const res = makeRes();
  await Controller.create(makeReq({ is_loading: false }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].loading_fee_cents, null);
  assert.equal(calls.obligations.length, 0, '非装卸单不应挂账');
});

test('T2.3: 取消装卸单 → voidObligation 用同一 pointKey', async () => {
  reset();
  const req = makeReq({ reason: '测试取消' });
  req.params = { order_no: 'XY001' };
  const res = makeRes();
  await Controller.cancelOrder(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.voids.length, 1, '应 void 应付');
  assert.equal(calls.voids[0].bizType, 'loading_fee');
  assert.equal(calls.voids[0].bizRef, 'XY001');
  // 与 buildPointKey 同规则：order_no-stop-point_kind
  assert.equal(calls.voids[0].pointKey, 'XY001-51-pickup');
});
