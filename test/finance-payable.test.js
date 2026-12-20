/**
 * test/finance-payable.test.js
 * T5.3 救济①可查：工人查自己名下 payable 的金额/出资平台/账龄/是否逾期。
 * 对抗式：worker_user_id 是唯一过滤维度，金额不接受调用方传入，不带 PII 回显。
 * 运行：node --test test/finance-payable.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

const DAY = 86400000;
const NOW = Date.parse('2026-12-20T10:00:00+08:00');
let ledgerItems = [];

const ledgerPath = require.resolve('../backend/services/PayoutLedgerService');
require.cache[ledgerPath] = {
  id: ledgerPath, filename: ledgerPath, loaded: true,
  exports: {
    listPayableByWorker: async params => {
      calls.ledgerParams.push(params);
      return ledgerItems.slice();
    },
  },
};
const calls = { ledgerParams: [] };

function rows(sql, params) {
  const p = params || [];
  if (/SELECT ord\.order_no, ord\.payer_platform_code, tp\.overdue_days/.test(sql)) {
    const out = [];
    for (const ref of p) {
      if (ref === 'XY-A1') out.push({ order_no: ref, payer_platform_code: 'partner_a', overdue_days: 7 });
      else if (ref === 'XY-B1') out.push({ order_no: ref, payer_platform_code: 'partner_b', overdue_days: 3 });
    }
    return out;
  }
  if (/SELECT id, created_at, biz_ref FROM payout_obligations WHERE id IN/.test(sql)) {
    const map = {
      1: { id: 1, created_at: new Date(NOW - 10 * DAY), biz_ref: 'XY-A1' },
      2: { id: 2, created_at: new Date(NOW - 1 * DAY), biz_ref: 'XY-B1' },
    };
    return p.map(id => map[id]).filter(Boolean);
  }
  return [];
}

const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({
      getConnection: async () => ({ execute: async (sql, params) => [rows(sql, params), []], release: () => {} }),
    }),
  }),
};

const Risk = require('../backend/services/PayoutRiskService');
// Controller 通过同一份 require.cache 拿到已 stub 底层依赖的服务
const FinanceController = require('../backend/controllers/FinanceController');

function makeReq(overrides = {}) {
  return { user: { userId: 7, role: 'worker' }, ...overrides };
}
function makeRes() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

function seed() {
  calls.ledgerParams = [];
  ledgerItems = [
    { id: 1, biz_type: 'loading_fee', biz_ref: 'XY-A1', point_key: 'XY-A1-order-order', amount_cents: 3000, brand_tenant_id: 42, payout_channel: 'xiaoyi', worker_user_id: 7, authorization_id: 'AUTH1', worker_openid: null, status: 'payable' },
    { id: 2, biz_type: 'loading_fee', biz_ref: 'XY-B1', point_key: 'XY-B1-order-order', amount_cents: 1500, brand_tenant_id: 43, payout_channel: 'xiaoyi', worker_user_id: 7, authorization_id: 'AUTH2', worker_openid: null, status: 'payable' },
  ];
}

test('T5.3: 只按 worker_user_id 取数，不传金额/品牌/商户号', async () => {
  seed();
  const r = await Risk.listPayableForWorker(7, NOW);
  assert.equal(r.ok, true);
  assert.deepEqual(calls.ledgerParams[0], { workerUserId: 7 });
  assert.equal(r.count, 2);
  assert.equal(r.total_cents, 4500);
});

test('T5.3: 带出资平台、账龄与逾期标记', async () => {
  seed();
  const r = await Risk.listPayableForWorker(7, NOW);
  const [a, b] = r.items;
  assert.equal(a.payer_platform_code, 'partner_a');
  assert.equal(a.age_days, 10);
  assert.equal(a.overdue, true); // 10 天 > partner_a 的 7 天
  assert.equal(b.payer_platform_code, 'partner_b');
  assert.equal(b.age_days, 1);
  assert.equal(b.overdue, false); // 1 天 < partner_b 的 3 天
  assert.equal(a.amount_cents, 3000);
  assert.equal(a.created_at, new Date(NOW - 10 * DAY).toISOString());
});

test('T5.3: 无名下 payable 返回空列表（不报错、不越权）', async () => {
  seed();
  ledgerItems = [];
  const r = await Risk.listPayableForWorker(7, NOW);
  assert.equal(r.ok, true);
  assert.deepEqual(r.items, []);
  assert.equal(r.total_cents, 0);
});

test('T5.3: 工人端 401（无 JWT）', async () => {
  seed();
  const res = makeRes();
  await FinanceController.getPayable(makeReq({ user: null }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(calls.ledgerParams.length, 0);
});

test('T5.3: 工人端返回 items/count/total_cents 结构', async () => {
  seed();
  // Controller 用的是真实 Risk 服务（本夹具已 stub 其底层 ledger + connection）
  const res = makeRes();
  await FinanceController.getPayable(makeReq(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.count, 2);
  assert.equal(res.body.data.total_cents, 4500);
  assert.equal(res.body.data.items[0].payer_platform_code, 'partner_a');
  assert.ok(!JSON.stringify(res.body).includes('authorization_id'));
  assert.ok(!JSON.stringify(res.body).includes('worker_openid'));
});
