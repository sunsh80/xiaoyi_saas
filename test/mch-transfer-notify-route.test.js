/**
 * test/mch-transfer-notify-route.test.js —— X3 公网回执前置判据
 *
 * 根因（2026-12-17 20:5x 生产实测）：server.js 先挂 `app.use('/api', apiRoutes)`，
 * 而 apiRoutes 顶部 router.use 对全部 /api/* 调 tenantMiddleware；
 * tenant.js 的豁免列表没有 `/api/v1/payments/wechat/transfer-notify`。
 * 微信 APIv3 回执不带 x-tenant-code，经公网 nginx 转发时 Host=api.ifyes.top
 * 又会被「从子域名推导 tenant_code」取成 'api' ⇒ 恒 400，回执永远关不了账。
 *
 * 覆盖：无租户头可达、公网 Host 可达、豁免面不扩大、既有租户链路不回退、
 *       既有 webhook 豁免不回退、路由与控制器的静态契约。
 * 运行：node --test test/mch-transfer-notify-route.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
// 生产依赖只装在 backend/node_modules（根无 node_modules），从 backend 目录解析。
const backendDir = path.join(__dirname, '..', 'backend');
const backendRequire = require('node:module').createRequire(path.join(backendDir, 'server.js'));
const express = backendRequire('express');

const tenantPath = require.resolve('../backend/middleware/tenant');
// 只打桩 mysql2 连接池，保留真实 tenantMiddleware 逻辑（否则空壳中间件会挂住请求）。
// tenant.js 从 backend/ 解析依赖，桩必须打在同一个模块实例上（根与 backend 各有一份 mysql2）。
const mysqlPath = require.resolve('mysql2/promise', {
  paths: [path.join(__dirname, '..', 'backend')],
});
const fakePool = {
  execute: async () => [[{ id: 1, name: 'stub-tenant', status: 1 }], []],
  getConnection: async () => ({ execute: async () => [[], []], release: () => {} }),
  end: async () => {},
};
require.cache[mysqlPath] = {
  id: mysqlPath,
  filename: mysqlPath,
  loaded: true,
  exports: { createPool: () => fakePool },
};
const tenantMiddleware = require('../backend/middleware/tenant');

const NOTIFY_PATH = '/api/v1/payments/wechat/transfer-notify';

let server;
let baseUrl;

function start() {
  return new Promise(resolve => {
    const app = express();
    app.use(express.json());
    app.use(tenantMiddleware);
    app.post(NOTIFY_PATH, (req, res) =>
      res.status(200).json({ code: 'SUCCESS', reached: 'transfer-notify' })
    );
    app.post('/api/v1/webhook/incoming/saas/payable', (req, res) =>
      res.status(200).json({ reached: 'webhook-incoming' })
    );
    app.post('/api/v1/webhook/incoming/:platform_code', (req, res) =>
      res.status(200).json({ reached: 'webhook-incoming-generic' })
    );
    app.all('/api/*', (req, res) => res.status(200).json({ reached: 'tenant-route', tenantCode: req.tenantCode }));
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

function post(urlPath, { headers = {}, body = {} } = {}) {
  return fetch(baseUrl + urlPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('setup: 起真实 express 服务', async () => {
  await start();
  assert.ok(baseUrl);
});

test('① 微信回执不带 x-tenant-code 必须到达控制器（不得 400）', async () => {
  const res = await post(NOTIFY_PATH, { body: { id: 'cb-1', resource: { ciphertext: 'x' } } });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.reached, 'transfer-notify');
});

test('② 公网 Host=api.ifyes.top 且不带头，不得被子域名推导成 api 而 404', async () => {
  const res = await post(NOTIFY_PATH, {
    headers: { Host: 'api.ifyes.top', 'X-Forwarded-Proto': 'https' },
    body: { id: 'cb-2' },
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.reached, 'transfer-notify');
});

test('③ 豁免面不扩大：其他 /api 路径无租户头仍须 400', async () => {
  const res = await post('/api/orders', { body: {} });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.match(json.message, /Missing x-tenant-code/);
});

test('④ 既有租户链路不回退：带 x-tenant-code 的普通 /api 路径仍放行', async () => {
  const res = await post('/api/orders', { headers: { 'x-tenant-code': 'BRAND_76' }, body: {} });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.reached, 'tenant-route');
  assert.equal(json.tenantCode, 'BRAND_76');
});

test('⑤ 既有 webhook 入站豁免不回退', async () => {
  const res = await post('/api/v1/webhook/incoming/saas/payable', { body: {} });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.reached, 'webhook-incoming');
});

test('⑥ 静态契约：tenant.js / v1.js 双层豁免 + 控制器不依赖租户上下文', () => {
  const root = path.join(__dirname, '..', 'backend');
  const tenantSrc = fs.readFileSync(path.join(root, 'middleware/tenant.js'), 'utf8');
  const v1Src = fs.readFileSync(path.join(root, 'routes/v1.js'), 'utf8');
  const ctrlSrc = fs.readFileSync(path.join(root, 'controllers/MchTransferController.js'), 'utf8');
  assert.match(tenantSrc, /\/v1\/payments\/wechat\/transfer-notify/);
  assert.match(v1Src, /req\.path === '\/payments\/wechat\/transfer-notify'/);
  const transferNotifyBody = ctrlSrc.slice(
    ctrlSrc.indexOf('static async transferNotify'),
    ctrlSrc.indexOf('static async receivePayable')
  );
  assert.ok(transferNotifyBody.length > 0);
  assert.doesNotMatch(transferNotifyBody, /req\.tenantCode|req\.tenantDb/);
  assert.match(transferNotifyBody, /decryptCallbackResource/);
});

test('teardown: 关闭服务', async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});
