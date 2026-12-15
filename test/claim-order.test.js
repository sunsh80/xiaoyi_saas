/**
 * test/claim-order.test.js —— 工人抢单判据（装卸协同 抢单链）
 * 覆盖：仅 worker 可抢、pending 才可抢、原子 WHERE 防重复、跨租户 start/complete 按接单人放行。
 * 运行：node --test test/claim-order.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

// stub tenant 连接：捕获 SQL，避免真实 DB
const tenantPath = require.resolve('../backend/middleware/tenant');
const captured = [];
const fakeConnection = {
  execute: async (sql, params) => {
    captured.push({ sql, params });
    return [{ affectedRows: 1 }, []];
  },
};
require.cache[tenantPath] = {
  id: tenantPath,
  filename: tenantPath,
  loaded: true,
  exports: Object.assign(() => {}, {
    // claimOrder 直接 pool.execute；startOrder 经 Order.update（已 stub）
    getTenantConnection: () => fakeConnection,
  }),
};

// stub Order 模型：findById 可控返回
const modelPath = require.resolve('../backend/models/Order');
let fakeOrder = { id: 1, status: 'pending', assignee_user_id: null, tenant_id: 9 };
require.cache[modelPath] = {
  id: modelPath,
  filename: modelPath,
  loaded: true,
  exports: {
    findById: async () => (fakeOrder ? { ...fakeOrder, toJSON: () => fakeOrder } : null),
    update: async () => ({ ...fakeOrder }),
  },
};

const OrderController = require('../backend/controllers/OrderController');

function res() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function makeReq(overrides = {}) {
  return {
    params: { id: '1' },
    tenantCode: 'labor',
    currentTenant: { id: 100 },
    user: { userId: 42, role: 'worker', tenantId: null },
    ...overrides,
  };
}

test('非 worker 不能抢单', async () => {
  const r = res();
  await OrderController.claimOrder(makeReq({ user: { userId: 1, role: 'tenant_user' } }), r);
  assert.strictEqual(r.statusCode, 403);
});

test('无 JWT 身份不能抢单', async () => {
  const r = res();
  await OrderController.claimOrder(makeReq({ user: undefined }), r);
  assert.strictEqual(r.statusCode, 403);
});

test('非 pending 订单不能抢', async () => {
  fakeOrder = { id: 1, status: 'assigned', assignee_user_id: 42, tenant_id: 9 };
  const r = res();
  await OrderController.claimOrder(makeReq(), r);
  assert.strictEqual(r.statusCode, 409);
});

test('抢单 SQL 带 pending + 未分配条件（原子防重复）', async () => {
  fakeOrder = { id: 1, status: 'pending', assignee_user_id: null, tenant_id: 9 };
  captured.length = 0;
  const r = res();
  await OrderController.claimOrder(makeReq(), r);
  assert.strictEqual(r.statusCode, 200);
  assert.strictEqual(r.body.success, true);
  const sql = captured.map(c => c.sql).join(' ');
  assert.ok(sql.includes("status = 'pending'"), 'WHERE 必带 pending');
  assert.ok(sql.includes('assignee_user_id IS NULL'), 'WHERE 必带未分配');
  assert.deepStrictEqual(captured[0].params, [42, '1']);
});

test('并发抢单 affectedRows=0 → 409 已抢', async () => {
  fakeOrder = { id: 1, status: 'pending', assignee_user_id: null, tenant_id: 9 };
  fakeConnection.execute = async () => [{ affectedRows: 0 }, []];
  const r = res();
  await OrderController.claimOrder(makeReq(), r);
  assert.strictEqual(r.statusCode, 409);
  fakeConnection.execute = async () => [{ affectedRows: 1 }, []];
});

test('worker 可 start 跨租户自己的单；非接单人 403', async () => {
  fakeOrder = { id: 1, status: 'assigned', assignee_user_id: 42, tenant_id: 9 };
  const okReq = makeReq();
  const okRes = res();
  await OrderController.startOrder(okReq, okRes);
  assert.strictEqual(okRes.statusCode, 200, '接单人可开工');

  const badRes = res();
  await OrderController.startOrder(makeReq({ user: { userId: 99, role: 'worker' } }), badRes);
  assert.strictEqual(badRes.statusCode, 403, '非接单人不可开工');
});

test('非 worker 仍受租户隔离（跨租户 404）', async () => {
  fakeOrder = { id: 1, status: 'assigned', assignee_user_id: 42, tenant_id: 9 };
  const r = res();
  await OrderController.startOrder(makeReq({ user: { userId: 1, role: 'tenant_user' } }), r);
  assert.strictEqual(r.statusCode, 404);
});
