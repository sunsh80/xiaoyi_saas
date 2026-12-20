/**
 * test/admin-auth.test.js
 * T5 收口：总后台 mock token → 真实登录 + 存量 admin 端点统一角色校验。
 *
 * 覆盖：
 *  - AdminAuthController.login：缺参/账号不存在/密码错/禁用/非管理员角色/成功 JWT 载荷
 *  - AdminAuthController.me：仅接受 isAdmin=true 的管理端 JWT
 *  - api.js 守卫显式豁免 /auth/admin/（总后台登录不带 x-tenant-code）
 *  - admin.js 路由级 requireAdmin 覆盖存量端点（401 / 403 / 放行）
 *  - 前端 login.html 与 admin.js 不再依赖 mock token
 *
 * 运行：node --test test/admin-auth.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const root = path.join(__dirname, '..');
process.env.JWT_SECRET = 'test-admin-auth-secret-0123456789';

let adminRows = [];
let executed = [];
let tenantCalls = 0;

const fakeConn = {
  execute: async (sql, params) => {
    executed.push({ sql, params });
    if (/FROM admin_users WHERE username/.test(sql)) return [adminRows, []];
    if (/UPDATE admin_users SET last_login_at/.test(sql)) return [{ affectedRows: 1 }, []];
    return [[], []];
  },
  getConnection: async () => ({
    execute: fakeConn.execute,
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  }),
};

// stub tenant 模块：getTenantConnection 给可控假连接；tenantMiddleware 记录调用并回现网 400
const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign((req, res) => {
    tenantCalls += 1;
    res.status(400).json({ success: false, message: 'Missing x-tenant-code header or invalid context' });
  }, { getTenantConnection: () => fakeConn }),
};

const AdminAuthController = require('../backend/controllers/AdminAuthController');
const apiRoutes = require('../backend/routes/api');
const adminRoutes = require('../backend/routes/admin');

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

function reset() {
  adminRows = [];
  executed = [];
  tenantCalls = 0;
}

async function withApp(router, fn) {
  const app = express();
  app.use(express.json());
  // 模拟 server.js 的 JWT 中间件：无效 token 静默放过（不设 req.user）
  app.use((req, res, next) => {
    const h = req.headers.authorization;
    if (h && h.startsWith('Bearer ')) {
      try { req.user = jwt.verify(h.substring(7), process.env.JWT_SECRET); } catch (e) { /* silent */ }
    }
    next();
  });
  app.use('/api', router);
  app.use('*', (req, res) => res.status(404).json({ success: false, message: 'NOT_FOUND' }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------------- AdminAuthController.login ----------------

test('login：缺少用户名或密码返回 400', async () => {
  reset();
  const res = mockRes();
  await AdminAuthController.login({ body: { username: 'admin' } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
});

test('login：账号不存在与密码错误统一返回 401（防账号枚举）', async () => {
  reset();
  let res = mockRes();
  await AdminAuthController.login({ body: { username: 'ghost', password: 'x' } }, res);
  assert.equal(res.statusCode, 401);

  adminRows = [{ id: 1, username: 'admin', password_hash: await bcrypt.hash('right', 10), real_name: '管理员', role: 'super_admin', status: 1 }];
  res = mockRes();
  await AdminAuthController.login({ body: { username: 'admin', password: 'wrong' } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.message, '用户名或密码错误');
});

test('login：status!=1 返回 401，且不签发 token', async () => {
  reset();
  adminRows = [{ id: 2, username: 'disabled', password_hash: await bcrypt.hash('p', 10), real_name: null, role: 'admin', status: 0 }];
  const res = mockRes();
  await AdminAuthController.login({ body: { username: 'disabled', password: 'p' } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.message, '账户已被禁用');
  assert.equal(res.body.data, undefined);
});

test('login：operator 等不在 PRIVILEGED_ROLES 的角色返回 403', async () => {
  reset();
  adminRows = [{ id: 3, username: 'op', password_hash: await bcrypt.hash('p', 10), real_name: null, role: 'operator', status: 1 }];
  const res = mockRes();
  await AdminAuthController.login({ body: { username: 'op', password: 'p' } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'ADMIN_ROLE_REQUIRED');
});

test('login：成功签发含 role/isAdmin 的 JWT，并更新 last_login_at', async () => {
  reset();
  adminRows = [{ id: 7, username: 'admin', password_hash: await bcrypt.hash('p@ss', 10), real_name: '系统管理员', role: 'super_admin', status: 1 }];
  const res = mockRes();
  await AdminAuthController.login({ body: { username: 'admin', password: 'p@ss' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);

  const token = res.body.data.token;
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  assert.equal(decoded.userId, 7);
  assert.equal(decoded.role, 'super_admin');
  assert.equal(decoded.isAdmin, true);
  assert.equal(res.body.data.user.username, 'admin');
  assert.ok(decoded.exp > decoded.iat, 'token 必须有过期时间');

  const audit = executed.find(e => /UPDATE admin_users SET last_login_at/.test(e.sql));
  assert.ok(audit, '应更新 last_login_at');
  assert.deepEqual(audit.params, [7]);
  const query = executed.find(e => /FROM admin_users WHERE username/.test(e.sql));
  assert.deepEqual(query.params, ['admin'], '用户名必须走占位符，不拼 SQL');
});

// ---------------- AdminAuthController.me ----------------

test('me：无 req.user / 非管理端 JWT 返回 401', async () => {
  let res = mockRes();
  await AdminAuthController.me({}, res);
  assert.equal(res.statusCode, 401);

  res = mockRes();
  await AdminAuthController.me({ user: { userId: 1, role: 'worker' } }, res);
  assert.equal(res.statusCode, 401);
});

test('me：isAdmin=true 时返回身份摘要', async () => {
  const res = mockRes();
  await AdminAuthController.me({ user: { userId: 7, username: 'admin', role: 'super_admin', isAdmin: true } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data, { userId: 7, username: 'admin', role: 'super_admin' });
});

// ---------------- api.js 守卫豁免 ----------------

test('行为：/api/auth/admin/login 不带 x-tenant-code 也能到达控制器', async () => {
  reset();
  adminRows = [{ id: 7, username: 'admin', password_hash: await bcrypt.hash('p@ss', 10), real_name: null, role: 'super_admin', status: 1 }];
  await withApp(apiRoutes, async (base) => {
    const r = await fetch(`${base}/api/auth/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'p@ss' }),
    });
    assert.equal(r.status, 200, '不应被 x-tenant-code 校验拦成 400');
    const body = await r.json();
    assert.equal(body.success, true);
    assert.equal(tenantCalls, 0, '/auth/admin/ 不应触发全局 tenantMiddleware');
  });
});

test('行为：/api/auth/admin/me 权限外 token 返回 401；存量 /api 路由仍走租户校验', async () => {
  reset();
  await withApp(apiRoutes, async (base) => {
    const me = await fetch(`${base}/api/auth/admin/me`);
    assert.equal(me.status, 401);
    const legacy = await fetch(`${base}/api/finance/account`);
    assert.equal(legacy.status, 400, '存量 /api 路由仍应走租户校验');
    assert.equal(tenantCalls, 1);
  });
});

// ---------------- admin.js 统一角色校验 ----------------

test('行为：存量 admin 端点无 token / mock token 一律 401', async () => {
  reset();
  await withApp(adminRoutes, async (base) => {
    const noToken = await fetch(`${base}/api/admin/tenants`);
    assert.equal(noToken.status, 401);

    const mockToken = await fetch(`${base}/api/admin/tenants`, {
      headers: { Authorization: 'Bearer mock_admin_token_for_demo' },
    });
    assert.equal(mockToken.status, 401, 'mock token 不能再免鉴权使用总后台');
  });
});

test('行为：worker 角色 JWT 返回 403，admin 角色放行守卫', async () => {
  reset();
  const worker = jwt.sign({ userId: 9, role: 'worker' }, process.env.JWT_SECRET);
  const admin = jwt.sign({ userId: 7, username: 'admin', role: 'super_admin', isAdmin: true }, process.env.JWT_SECRET);
  await withApp(adminRoutes, async (base) => {
    const denied = await fetch(`${base}/api/admin/tenants`, { headers: { Authorization: `Bearer ${worker}` } });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, 'ADMIN_ROLE_REQUIRED');

    const allowed = await fetch(`${base}/api/admin/payout/risks`, { headers: { Authorization: `Bearer ${admin}` } });
    assert.notEqual(allowed.status, 401);
    assert.notEqual(allowed.status, 403, '管理员 JWT 应通过路由级守卫');
  });
});

test('行为：admin.js 全局守卫不拦 /api/v1/*（第三方 API Key 体系，防派单/回调断链）', async () => {
  reset();
  await withApp(adminRoutes, async (base) => {
    // adminRoutes 挂在 /api 且先于 /api/v1 路由，若不豁免会 401「未登录或会话无效」
    const res = await fetch(`${base}/api/v1/platforms/saas`, {
      headers: { 'X-Api-Key': 'probe' },
    });
    assert.notEqual(res.status, 401, '/v1 必须由 apiKeyAuth 处理，不得被管理端 JWT 守卫拦下');
    const routes = fs.readFileSync(path.join(root, 'backend/routes/admin.js'), 'utf8');
    assert.match(routes, /req\.path\.startsWith\('\/v1\/'\)/);
  });
});

test('行为：api.js 守卫豁免 /auth/*（公开入驻不带 x-tenant-code 不进 tenantMiddleware）', async () => {
  reset();
  await withApp(apiRoutes, async (base) => {
    const res = await fetch(`${base}/api/auth/tenant-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(tenantCalls, 0, '认证端点不得触发 tenantMiddleware');
    assert.notEqual(body.message, 'Missing x-tenant-code header or invalid context',
      '公开派单方入驻不能被租户守卫打成 400');
  });
  const routes = fs.readFileSync(path.join(root, 'backend/routes/api.js'), 'utf8');
  assert.match(routes, /req\.path\.startsWith\('\/auth\/'\)/);
});

test('行为：admin.js 全局守卫不拦 /api/auth/*（公开入驻注册链路）', async () => {
  reset();
  await withApp(adminRoutes, async (base) => {
    const res = await fetch(`${base}/api/auth/tenant-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.notEqual(res.status, 401, '/auth 公开端点不得被管理端 JWT 守卫拦下');
  });
  const routes = fs.readFileSync(path.join(root, 'backend/routes/admin.js'), 'utf8');
  assert.match(routes, /req\.path\.startsWith\('\/auth\/'\)/);
});

// ---------------- 前端静态断言 ----------------

test('静态：login.html 去掉 mock token 并接真实登录接口', () => {
  const html = fs.readFileSync(path.join(root, 'admin/login.html'), 'utf8');
  assert.ok(!html.includes('mock_admin_token_for_demo'), '不得再写死 mock token');
  assert.ok(html.includes('/api/auth/admin/login'));
  assert.ok(html.includes("localStorage.setItem('admin_token', data.data.token)"));
});

test('静态：admin.js 校验 token 有效性并处理 401；admin.js 路由挂 requireAdmin', () => {
  const js = fs.readFileSync(path.join(root, 'admin/assets/js/admin.js'), 'utf8');
  assert.ok(js.includes('/api/auth/admin/me'));
  assert.ok(js.includes('response.status === 401'));
  const routes = fs.readFileSync(path.join(root, 'backend/routes/admin.js'), 'utf8');
  assert.ok(routes.includes('requireAdmin'));
  const guardAt = routes.indexOf('router.use((req, res, next)');
  const firstRouteAt = routes.indexOf("router.get('/admin/tenants'");
  assert.ok(guardAt > -1 && guardAt < firstRouteAt, '守卫必须在所有存量路由之前');
});
