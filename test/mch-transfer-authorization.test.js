/**
 * test/mch-transfer-authorization.test.js —— A2 甲：免确认收款授权链路判据
 *
 * 覆盖：授权单号稳定哈希、发起授权请求体（HTTPS/无参数/无特殊字符）、
 *       已生效复用不重复发起、发起/确认/落库幂等、只认 TAKING_EFFECT、
 *       控制器 worker 鉴权、回调只 ACK 不落业务状态、路由/页面/契约接线。
 * 运行：node --test test/mch-transfer-authorization.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tenantPath = require.resolve('../backend/middleware/tenant');
let activeConnection = null;
let handlers = [];
const captured = [];
const baseConnection = () => ({
  execute: async (sql, params) => {
    captured.push({ sql, params });
    for (const h of handlers) if (h.match.test(sql)) return h.fn(sql, params);
    return [[], []];
  },
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release: () => {},
});
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({ getConnection: async () => activeConnection }),
  }),
};

const Transfer = require('../backend/services/MchTransferService');
const Auth = require('../backend/services/MchTransferAuthorizationService');
const Controller = require('../backend/controllers/MchTransferAuthorizationController');

const V1 = fs.readFileSync(path.join(ROOT, 'backend/routes/v1.js'), 'utf8');
const APP_JSON = fs.readFileSync(path.join(ROOT, 'frontend/miniprogram/app.json'), 'utf8');
const PAGE_JS = fs.readFileSync(
  path.join(ROOT, 'frontend/miniprogram/pages/auth/payout-authorization/payout-authorization.js'), 'utf8');
const AUTH_SRC = fs.readFileSync(
  path.join(ROOT, 'backend/services/MchTransferAuthorizationService.js'), 'utf8');
const CTRL_SRC = fs.readFileSync(
  path.join(ROOT, 'backend/controllers/MchTransferAuthorizationController.js'), 'utf8');

const CONFIG = {
  app_id: 'wxcaf2858a89da3d5b',
  mch_id: '1623979720',
  serial_no: 'S1',
  transfer_scene_id: '1009',
  payout_channel: 'xiaoyi',
  status: 1,
  ready: true,
};
let apiCalls = [];
let apiResponse = null;

function reset(list = []) {
  handlers = list;
  captured.length = 0;
  apiCalls = [];
  apiResponse = null;
  activeConnection = baseConnection();
  Transfer.loadConfig = async () => ({ ...CONFIG });
  Transfer.callWechatAPI = async (config, options) => {
    apiCalls.push(options);
    return apiResponse || { status: 200, body: {} };
  };
}

const workerHandler = () => [{
  match: /FROM users WHERE id = \? AND role = 'worker'/,
  fn: () => [[{ id: 2, openid: 'oRealWorkerOpenid' }], []],
}];

function mockRes() {
  return {
    code: null, payload: null,
    status(c) { this.code = c; return this; },
    json(p) { this.payload = p; return this; },
  };
}

// ── 1. 纯函数判据 ───────────────────────────────────────────────
test('A1 授权单号按 (brand, worker) 稳定哈希、不含 PII、非法入参拒绝', () => {
  const a = Auth.resolveOutAuthorizationNo({ brandTenantId: 76, workerUserId: 2 });
  const b = Auth.resolveOutAuthorizationNo({ brandTenantId: 76, workerUserId: 2 });
  const c = Auth.resolveOutAuthorizationNo({ brandTenantId: 76, workerUserId: 3 });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.startsWith('XYAUTH'));
  assert.match(a, /^XYAUTH[0-9A-F]{16}$/, '必须是 XYAUTH + 16 位稳定哈希，不能是可枚举自增号');
  assert.ok(!a.includes('oRealWorkerOpenid'));
  assert.ok(a.length <= 32);
  assert.equal(Auth.resolveOutAuthorizationNo({ brandTenantId: 76 }), null);
});

test('A2 buildAuthorizationBody 必填齐备、HTTPS 无参数、无特殊字符', () => {
  const ok = Auth.buildAuthorizationBody(CONFIG, {
    outAuthorizationNo: 'XYAUTH1', openid: 'oXXX', userDisplayName: 'wx_2',
  });
  assert.equal(ok.out_authorization_no, 'XYAUTH1');
  assert.equal(ok.authorization_notify_url, Auth.AUTHORIZATION_NOTIFY_URL);
  assert.equal(ok.transfer_scene_id, '1009');
  assert.equal(Auth.buildAuthorizationBody(CONFIG, {
    outAuthorizationNo: 'XYAUTH1', openid: 'oXXX', userDisplayName: 'wx_2',
    notifyUrl: 'http://localhost:4000/notify',
  }), null);
  assert.equal(Auth.buildAuthorizationBody(CONFIG, {
    outAuthorizationNo: 'XYAUTH1', openid: 'oXXX', userDisplayName: 'wx_2',
    notifyUrl: 'https://api.ifyes.top/xy/notify?a=1',
  }), null);
  assert.equal(Auth.buildAuthorizationBody(CONFIG, {
    outAuthorizationNo: 'XYAUTH1', openid: 'oXXX', userDisplayName: '工人😀',
  }), null);
  assert.equal(Auth.buildAuthorizationBody(CONFIG, { openid: 'oXXX' }), null);
});

// ── 2. 发起授权 ─────────────────────────────────────────────────
test('A3 发起授权：调官方端点、落库、返回 package_info 与商户参数', async () => {
  reset(workerHandler());
  apiResponse = { status: 200, body: { state: 'WAIT_USER_CONFIRM', package_info: '0002-abc==' } };
  const r = await Auth.createAuthorization({ workerUserId: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.package_info, '0002-abc==');
  assert.equal(r.mch_id, '1623979720');
  assert.equal(r.app_id, 'wxcaf2858a89da3d5b');
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].method, 'POST');
  assert.equal(apiCalls[0].urlPath, '/v3/fund-app/mch-transfer/user-confirm-authorization');
  assert.equal(apiCalls[0].requestBody.openid, 'oRealWorkerOpenid');
  assert.equal(apiCalls[0].requestBody.user_display_name, 'wx_2');
  assert.ok(captured.some(c => c.sql.includes('INSERT INTO payout_authorizations')));
});

test('A4 已生效授权复用：不重复发起、不调微信', async () => {
  reset([{
    match: /FROM payout_authorizations/,
    fn: () => [[{
      id: 1, out_authorization_no: 'XYAUTH1', authorization_id: 'AUTH-REAL-001',
      state: 'TAKING_EFFECT',
    }], []],
  }]);
  const r = await Auth.createAuthorization({ workerUserId: 2 });
  assert.equal(r.alreadyEffective, true);
  assert.equal(apiCalls.length, 0);
});

test('A5 工人无 openid / 商户配置不就绪 → fail-closed 不发请求', async () => {
  reset();
  const noOpenid = await Auth.createAuthorization({ workerUserId: 2 });
  assert.equal(noOpenid.code, 'WORKER_OPENID_NOT_FOUND');
  assert.equal(apiCalls.length, 0);
  reset(workerHandler());
  Transfer.loadConfig = async () => ({ ...CONFIG, ready: false });
  const notReady = await Auth.createAuthorization({ workerUserId: 2 });
  assert.equal(notReady.code, 'MCH_CREDENTIAL_NOT_READY');
  assert.equal(apiCalls.length, 0);
});

// ── 3. 确认授权（唯一权威源） ───────────────────────────────────
test('A6 确认授权：GET 官方查询端点，TAKING_EFFECT 才落 authorization_id', async () => {
  reset();
  apiResponse = {
    status: 200,
    body: { state: 'TAKING_EFFECT', authorization_id: 'AUTH-REAL-001', openid: 'oRealWorkerOpenid' },
  };
  const r = await Auth.confirmAuthorization({ workerUserId: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.authorization_id, 'AUTH-REAL-001');
  assert.equal(apiCalls[0].method, 'GET');
  assert.equal(apiCalls[0].urlPath,
    '/v3/fund-app/mch-transfer/user-confirm-authorization/out-authorization-no/' +
    Auth.resolveOutAuthorizationNo({ brandTenantId: 76, workerUserId: 2 }));
  assert.equal(apiCalls[0].requestBody, null);
  const upsert = captured.find(c => c.sql.includes('INSERT INTO payout_authorizations'));
  assert.ok(upsert);
  assert.ok(upsert.params.includes('AUTH-REAL-001'));
  assert.match(upsert.sql, /authorization_id = IF\(VALUES\(authorization_id\) IS NOT NULL/);
});

test('A7 非生效 / 404 / 微信异常：不写 authorization_id，返回可判定 code', async () => {
  reset();
  apiResponse = { status: 200, body: { state: 'WAIT_USER_CONFIRM' } };
  const waiting = await Auth.confirmAuthorization({ workerUserId: 2 });
  assert.equal(waiting.code, 'AUTHORIZATION_NOT_EFFECTIVE');
  assert.ok(!captured.some(c => c.params && c.params.includes('AUTH-REAL-001')));

  // 授权已关闭但回调/查询仍带 authorization_id：不得当作生效（防误用已解除授权）
  reset();
  apiResponse = {
    status: 200,
    body: { state: 'CLOSED', authorization_id: 'AUTH-REAL-001', close_info: { close_reason: 'USER_CLOSE' } },
  };
  const closed = await Auth.confirmAuthorization({ workerUserId: 2 });
  assert.equal(closed.code, 'AUTHORIZATION_NOT_EFFECTIVE');
  const upsertClosed = captured.find(c => c.sql.includes('INSERT INTO payout_authorizations'));
  assert.ok(upsertClosed);
  assert.ok(!upsertClosed.params.includes('AUTH-REAL-001'), 'CLOSED 不得写入 authorization_id');

  reset();
  apiResponse = { status: 404, body: { code: 'NOT_FOUND' } };
  assert.equal((await Auth.confirmAuthorization({ workerUserId: 2 })).code, 'AUTHORIZATION_NOT_FOUND');

  reset();
  apiResponse = { status: 500, body: { code: 'SYSTEM_ERROR' } };
  assert.equal((await Auth.confirmAuthorization({ workerUserId: 2 })).code, 'WECHAT_API_ERROR');
});

test('A8 findActiveByWorker 只返回已生效授权', async () => {
  reset([{
    match: /FROM payout_authorizations/,
    fn: () => [[{ state: 'TAKING_EFFECT', authorization_id: 'AUTH-REAL-001' }], []],
  }]);
  assert.equal(await Auth.findActiveByWorker({ brandTenantId: 76, workerUserId: 2 }), 'AUTH-REAL-001');
  reset([{
    match: /FROM payout_authorizations/,
    fn: () => [[{ state: 'WAIT_USER_CONFIRM', authorization_id: null }], []],
  }]);
  assert.equal(await Auth.findActiveByWorker({ brandTenantId: 76, workerUserId: 2 }), null);
});

// ── 4. 控制器与接线 ─────────────────────────────────────────────
test('A9 控制器显式校验 worker 身份（全局 JWT 中间件会放行无 token）', async () => {
  reset();
  let res = mockRes();
  await Controller.create({ user: undefined }, res);
  assert.equal(res.code, 401);
  res = mockRes();
  await Controller.create({ user: { userId: 2, role: 'tenant_admin' } }, res);
  assert.equal(res.code, 403);
});

test('A10 授权结果通知只 ACK + 审计，不解析明文、不落业务状态', async () => {
  assert.match(CTRL_SRC, /ack_only=true/);
  assert.match(CTRL_SRC, /code: 'SUCCESS', message: 'OK'/);
  assert.ok(!/decryptCallbackResource|closeByNotify|upsertAuthorization/.test(CTRL_SRC));
});

test('A11 路由/迁移/OpenAPI/小程序页面接线齐备', () => {
  assert.match(V1, /payout-authorizations', MchTransferAuthorizationController\.create/);
  assert.match(V1, /payout-authorizations\/confirm', MchTransferAuthorizationController\.confirm/);
  assert.match(V1, /payout-authorizations\/state', MchTransferAuthorizationController\.state/);
  assert.match(V1, /authorization-notify', MchTransferAuthorizationController\.notify/);
  assert.match(V1, /req\.path === '\/payments\/wechat\/authorization-notify'/);
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/migrations/010_payout_authorizations.sql')));
  const openapi = fs.readFileSync(path.join(ROOT, 'openapi/openapi.yaml'), 'utf8');
  assert.match(openapi, /payout-authorization\.yaml#\/paths\/~1v1~1payout-authorizations'/);
  assert.ok(fs.existsSync(path.join(ROOT, 'openapi/paths/payout-authorization.yaml')));
  assert.match(APP_JSON, /pages\/auth\/payout-authorization\/payout-authorization/);
  assert.match(PAGE_JS, /wx\.requestMerchantTransfer/);
  assert.match(PAGE_JS, /appId !== r\.app_id/);
  assert.match(PAGE_JS, /payout-authorizations\/confirm/);
  assert.match(AUTH_SRC, /不信任回调明文/);
});
