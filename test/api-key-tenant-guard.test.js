/**
 * test/api-key-tenant-guard.test.js
 * 生产部署回归发现（2026-12-20）：server.js 先挂 /api（apiRoutes）再挂 /api/v1（v1Routes），
 * api.js 顶部的全局 tenantMiddleware 会先按 x-tenant-code 预置租户连接，
 * 导致 T6 派单方自助端点（只带 X-Api-Key）被误判 400，也重新打开
 * 「A key + B 租户头」的越权面。修复：api.js 对 /v1/ 整体跳过，交给 v1.js 自己的策略。
 * 运行：node --test test/api-key-tenant-guard.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const root = path.join(__dirname, '..');
const apiSrc = fs.readFileSync(path.join(root, 'backend/routes/api.js'), 'utf8');
const v1Src = fs.readFileSync(path.join(root, 'backend/routes/v1.js'), 'utf8');

// stub tenantMiddleware：记录调用并返回与现网一致的 400，避免测试连库
let calls = 0;
const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign((req, res) => {
    calls += 1;
    res.status(400).json({ success: false, message: 'Missing x-tenant-code header or invalid context' });
  }, {
    getTenantConnection: () => ({ execute: async () => [[], []] }),
  }),
};

const apiRoutes = require('../backend/routes/api');

function startApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  // 模拟 server.js 里排在后面的路由；这里不需要真挂 v1Routes（会连库）
  app.use('*', (req, res) => res.status(404).json({ success: false, message: 'NOT_FOUND' }));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function withServer(fn) {
  const server = await startApp();
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('静态：api.js 在 tenantMiddleware 调用前跳过 /v1/', () => {
  const guard = apiSrc.indexOf("req.path.startsWith('/v1/')");
  const invoke = apiSrc.indexOf('tenantMiddleware(req, res, next)');
  assert.ok(guard > -1, 'api.js 必须有 /v1/ 跳过分支');
  assert.ok(invoke > -1, 'api.js 必须保留 tenantMiddleware 调用');
  assert.ok(guard < invoke, '跳过分支必须在 tenantMiddleware 调用之前');
});

test('静态：v1.js 的 apiKeyAuth 白名单覆盖 T6 自助端点', () => {
  assert.match(v1Src, /platforms\\\/\[\^\/\]\+/);
  assert.match(v1Src, /isApiKeyRoute\(req\.path\)/);
});

test('行为：/api/v1/* 不触发全局租户中间件，存量 /api/* 仍触发', async () => {
  await withServer(async (port) => {
    calls = 0;
    const v1 = await fetch(`http://127.0.0.1:${port}/api/v1/platforms/saas`, {
      headers: { 'X-Api-Key': 'k_test' },
    });
    assert.notStrictEqual(v1.status, 400, '/v1 端点不应被 x-tenant-code 校验拦成 400');
    assert.strictEqual(v1.status, 404, '本测试未挂 v1Routes，应落到 404');
    assert.strictEqual(calls, 0, '/v1 路径不应调用全局 tenantMiddleware');

    const legacy = await fetch(`http://127.0.0.1:${port}/api/finance/account`);
    assert.strictEqual(legacy.status, 400, '存量 /api 路由仍应走租户校验');
    assert.strictEqual(calls, 1, '存量 /api 路由必须调用 tenantMiddleware');
  });
});

test('行为：/v1/ 下多个形状都不被租户头策略预置', async () => {
  await withServer(async (port) => {
    for (const p of [
      '/api/v1/orders',
      '/api/v1/orders/reconciliation',
      '/api/v1/platforms/saas/payouts',
      '/api/v1/platforms/saas/mch-apply',
      '/api/v1/webhook/incoming/saas/payable',
    ]) {
      calls = 0;
      const r = await fetch(`http://127.0.0.1:${port}${p}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'X-Api-Key': 'k_test' },
        body: '{}',
      });
      assert.notStrictEqual(r.status, 400, `${p} 不应被租户头校验拦截`);
      assert.strictEqual(calls, 0, `${p} 不应调用全局 tenantMiddleware`);
    }
  });
});
