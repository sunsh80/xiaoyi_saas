/**
 * test/third-party-tenant-isolation.test.js
 * T0.3 夹具 + T1.1/T1.2 越权用例：API Key 唯一决定租户 + Order Model 租户过滤。
 *
 * 覆盖：
 *   - 平台 A 的 key 即使用 B 的 x-tenant-code，也只能落到 A 的租户
 *   - Order 五个查询/更新方法的 SQL 必须带 tenant_id 条件
 *   - 同 third_party_order_no 在不同租户下不串单
 *
 * 运行：node --test test/third-party-tenant-isolation.test.js
 * 状态：T1 实现前为红（夹具已建，判据已写）
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

// ---------- 测试夹具：两个平台 / 两个租户 ----------
const FIXTURES = {
  platformA: { id: 1, code: 'partner_a', api_key: 'ak_a', owner_tenant_id: 10, status: 1 },
  platformB: { id: 2, code: 'partner_b', api_key: 'ak_b', owner_tenant_id: 20, status: 1 },
  tenantA: { id: 10, tenant_code: 'tenant_a', status: 1 },
  tenantB: { id: 20, tenant_code: 'tenant_b', status: 1 },
};

// ---------- stub ThirdPartyPlatform.findByApiKey ----------
const platformPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platformPath] = {
  id: platformPath,
  filename: platformPath,
  loaded: true,
  exports: {
    findByApiKey: async key => {
      const p = Object.values(FIXTURES).find(
        v => v && v.api_key === key && (v.status === 1 || v.status === 2)
      );
      return p ? { ...p } : null;
    },
  },
};

// ---------- stub tenant 连接：捕获 SQL ----------
const captured = [];
const fakeConnection = {
  execute: async (sql, params) => {
    captured.push({ sql, params });
    return [[], []];
  },
  release: () => {},
};
const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath,
  filename: tenantPath,
  loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({
      getConnection: async () => fakeConnection,
    }),
  }),
};

// ---------- stub Tenant.findById ----------
const tenantModelPath = require.resolve('../backend/models/Tenant');
require.cache[tenantModelPath] = {
  id: tenantModelPath,
  filename: tenantModelPath,
  loaded: true,
  exports: {
    findById: async id => {
      const t = Object.values(FIXTURES).find(
        v => v && v.tenant_code && v.id === id && v.status === 1
      );
      return t ? { ...t } : null;
    },
  },
};

const apiKeyAuth = require('../backend/middleware/apiKeyAuth');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

// ---------- T1.1 用例 ----------
test('T1.1: API Key 唯一决定租户——A 的 key 带 B 的租户头仍落 A', async () => {
  const req = {
    headers: { 'x-api-key': 'ak_a', 'x-tenant-code': 'tenant_b' },
  };
  const res = makeRes();
  let nextCalled = false;
  await apiKeyAuth(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, true, 'apiKeyAuth 应放行');
  assert.equal(req.thirdPartyPlatform.code, 'partner_a', '平台应为 A');
  assert.equal(
    req.currentTenant && req.currentTenant.id,
    FIXTURES.tenantA.id,
    '租户必须由 key 的 owner_tenant_id 决定，不能读请求头'
  );
});

test('T1.1: 无效 API Key 返回 401', async () => {
  const req = { headers: { 'x-api-key': 'bad_key' } };
  const res = makeRes();
  await apiKeyAuth(req, res, () => {});
  assert.equal(res.statusCode, 401);
});

test('T1.1: 未迁移平台（owner_tenant_id 缺失）fail-closed 返回 403', async () => {
  const original = FIXTURES.platformA.owner_tenant_id;
  FIXTURES.platformA.owner_tenant_id = null;
  const req = { headers: { 'x-api-key': 'ak_a' } };
  const res = makeRes();
  await apiKeyAuth(req, res, () => {});
  FIXTURES.platformA.owner_tenant_id = original;
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'PLATFORM_NOT_MIGRATED');
});

test('T1.1: 欠付冻结平台（status=2）返回 403 PLATFORM_SUSPENDED', async () => {
  const original = FIXTURES.platformA.status;
  FIXTURES.platformA.status = 2;
  const req = { headers: { 'x-api-key': 'ak_a' } };
  const res = makeRes();
  await apiKeyAuth(req, res, () => {});
  FIXTURES.platformA.status = original;
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'PLATFORM_SUSPENDED');
});

// ---------- T1.2 用例：Order Model SQL 必须带 tenant_id ----------
const Order = require('../backend/models/Order');

const methodsToCheck = [
  ['findById', [1, FIXTURES.tenantA.id]],
  ['findByOrderNo', ['XY001', FIXTURES.tenantA.id]],
  ['findByThirdPartyOrderNo', ['TP001', FIXTURES.tenantA.id]],
  ['update', [1, { status: 'cancelled' }, FIXTURES.tenantA.id]],
  ['findByDateRange', ['2026-01-01', '2026-02-01', FIXTURES.tenantA.id]],
];

for (const [name, args] of methodsToCheck) {
  test(`T1.2: Order.${name} 的 SQL 必须包含 tenant_id`, async () => {
    captured.length = 0;
    try {
      await Order[name](...args);
    } catch {
      // stub 下部分方法可能因返回 [] 而走不到深层，不影响 SQL 断言
    }
    assert.ok(captured.length > 0, `${name} 应发起 SQL`);
    assert.ok(
      captured.some(c => /tenant_id\s*=\s*\?/.test(c.sql)),
      `${name} 的 SQL 缺少 tenant_id = ?：${captured.map(c => c.sql).join(' | ')}`
    );
  });
}

test('T1.2: 同 third_party_order_no 跨租户不串单（SQL 同时带单号与租户）', async () => {
  captured.length = 0;
  await Order.findByThirdPartyOrderNo('TP001', 'tenant_a');
  const hit = captured.find(c => /third_party_order_no/.test(c.sql));
  assert.ok(hit, '应按 third_party_order_no 查询');
  assert.ok(/tenant_id\s*=\s*\?/.test(hit.sql), '必须同时按 tenant_id 过滤');
});
