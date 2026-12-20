/**
 * test/platform-onboarding.test.js
 * T6.1/T6.2/T6.3 落地前静态/纯函数与权限用例：入驻参数、密钥生成、归属校验、管理端鉴权。
 * 运行：node --test test/platform-onboarding.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

const Onboarding = require('../backend/services/PlatformOnboardingService');
const Credentials = require('../backend/utils/platformCredentials');
const PlatformSelfService = require('../backend/services/PlatformSelfService');
const AdminMchBindingController = require('../backend/controllers/AdminMchBindingController');

function makeRes() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

test('T6.1: 缺平台名称 → MISSING_PLATFORM_NAME', () => {
  const r = Onboarding.normalizePlatformParams({ callback_url: 'https://a.example/cb' }, 'TN202612200001');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'MISSING_PLATFORM_NAME');
});

test('T6.1: 平台编码非法 → INVALID_PLATFORM_CODE（只允许小写/数字/下划线）', () => {
  const r = Onboarding.normalizePlatformParams(
    { platform_name: 'A', platform_code: 'Partner-A!', callback_url: 'https://a.example/cb' }, 'TN1');
  assert.equal(r.code, 'INVALID_PLATFORM_CODE');
});

test('T6.1: 回调地址非法 → INVALID_CALLBACK_URL', () => {
  const r = Onboarding.normalizePlatformParams(
    { platform_name: 'A', callback_url: 'ftp://a.example' }, 'TN1');
  assert.equal(r.code, 'INVALID_CALLBACK_URL');
});

test('T6.1: 订阅事件非字符串数组 → INVALID_SUBSCRIBED_EVENTS', () => {
  const r = Onboarding.normalizePlatformParams(
    { platform_name: 'A', callback_url: 'https://a.example/cb', subscribed_events: [1, 2] }, 'TN1');
  assert.equal(r.code, 'INVALID_SUBSCRIBED_EVENTS');
});

test('T6.1: 编码留空按 tenantCode 派生；默认订阅含 5 类事件', () => {
  const r = Onboarding.normalizePlatformParams(
    { platform_name: '伙伴A', callback_url: 'https://a.example/cb' }, 'TN202612200001');
  assert.equal(r.ok, true);
  assert.equal(r.params.code, 'tp_tn202612200001');
  assert.equal(r.params.events.length, 5);
  assert.ok(r.params.events.includes('order.loading.payable.overdue'));
});

test('T6.2: 密钥用 CSPRNG，格式与唯一性符合约束', () => {
  const a = Credentials.generatePair();
  const b = Credentials.generatePair();
  assert.ok(a.apiKey.startsWith('xy_'));
  assert.equal(a.apiKey.length, 3 + 48);
  assert.equal(a.apiSecret.length, 64);
  assert.notEqual(a.apiKey, b.apiKey);
  assert.notEqual(a.apiSecret, b.apiSecret);
  assert.match(a.apiSecret, /^[0-9a-f]{64}$/);
});

test('T6.4: 路径 code 与 API Key 平台不符 → 403 PLATFORM_CODE_MISMATCH', () => {
  const denied = PlatformSelfService.assertOwnCode('partner_b', { code: 'partner_a' });
  assert.equal(denied.status, 403);
  assert.equal(denied.code, 'PLATFORM_CODE_MISMATCH');
  assert.equal(PlatformSelfService.assertOwnCode('partner_a', { code: 'partner_a' }), null);
});

test('T6.4: 自助更新白名单不含管理员专属字段', () => {
  assert.deepEqual(PlatformSelfService.ALLOWED_UPDATE_FIELDS, ['name', 'callback_url', 'subscribed_events']);
  for (const f of ['status', 'api_secret', 'dry_run', 'credit_limit_cents', 'owner_tenant_id']) {
    assert.ok(PlatformSelfService.FORBIDDEN_UPDATE_FIELDS.includes(f));
  }
});

test('T6.3: 违约方（worker）JWT 不能查看/审批商户号绑定', async () => {
  const req = { user: { userId: 7, role: 'worker' }, query: {}, params: {}, body: {} };
  const res1 = makeRes();
  await AdminMchBindingController.list(req, res1);
  assert.equal(res1.statusCode, 403);
  assert.equal(res1.body.code, 'ADMIN_ROLE_REQUIRED');
  const res2 = makeRes();
  await AdminMchBindingController.approve(req, res2);
  assert.equal(res2.statusCode, 403);
});

test('T6.3: 无 JWT → 401', async () => {
  const res = makeRes();
  await AdminMchBindingController.list({ user: null, query: {} }, res);
  assert.equal(res.statusCode, 401);
});

test('T6.1: 入驻端点以函数引用挂载，tenantRegister 内不得用 this.*（生产验收回归）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../backend/controllers/AuthController.js'), 'utf8');
  const start = src.indexOf('static async tenantRegister');
  const end = src.indexOf('static async workerRegister', start);
  const segment = src.slice(start, end);
  assert.ok(start > -1 && end > start);
  assert.doesNotMatch(segment, /this\.\w+/, 'Express 传函数引用时 this 为 undefined，必须用类名');
  assert.match(segment, /AuthController\.checkTenantPhoneExists/);
  assert.match(segment, /AuthController\.generateTenantCode/);
  const tenantRoutes = fs.readFileSync(path.join(__dirname, '../backend/routes/tenant.js'), 'utf8');
  assert.match(tenantRoutes, /router\.post\('\/auth\/tenant-register', AuthController\.tenantRegister\)/);
});

test('T6.1: 公开 /auth/* 端点豁免租户守卫与管理端 JWT 守卫', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const f of ['backend/routes/api.js', 'backend/routes/admin.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(src, /req\.path\.startsWith\('\/auth\/'\)/, f + ' 必须豁免 /auth/');
  }
});
