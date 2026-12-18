'use strict';

/**
 * 小蚁小程序租户配置判据（2026-12-18）
 *
 * 背景：换用 WMS AppID 发布后发现登录页 tenantList 仍是 tenant1/2/3 三个假值，
 * 而后端 tenantMiddleware 按 `WHERE tenant_code = ? AND status = 1` 查生产 tenants，
 * 选任何一项都会 404「租户不存在或已被禁用」⇒ 发布后无法登录。
 * 生产 tenants 实况：saas(id=1) / DAHEINIU(id=2) / BRAND_76(id=3)，均 status=1。
 *
 * 本测试锁死：租户 code 集合、无假值残留、默认兜底租户、强制选租户、后端事实源。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MP = path.join(ROOT, 'frontend', 'miniprogram');
const LOGIN = path.join(MP, 'pages/login/login.js');
const APP = path.join(MP, 'app.js');
const TENANT_MW = path.join(ROOT, 'backend/middleware/tenant.js');
const read = p => fs.readFileSync(p, 'utf8');
const PROD_CODES = ['saas', 'DAHEINIU', 'BRAND_76'];

test('T1 登录页租户 code 集合等于生产 status=1 的 tenants', () => {
  const src = read(LOGIN);
  const codes = [...src.matchAll(/code:\s*'([^']+)'/g)].map(m => m[1]);
  assert.deepEqual(codes.slice().sort(), PROD_CODES.slice().sort());
});

test('T2 小程序内无假租户码残留', () => {
  const src = read(LOGIN) + read(APP);
  for (const fake of ['tenant1', 'tenant2', 'tenant3', 'TEST_TENANT']) {
    assert.doesNotMatch(src, new RegExp(fake), `残留假租户码 ${fake}`);
  }
});

test('T3 app.js 默认兜底租户码为 saas（两处）', () => {
  const src = read(APP);
  const hits = [...src.matchAll(/this\.globalData\.tenantCode = '([^']+)'/g)].map(m => m[1]);
  assert.ok(hits.length >= 2);
  for (const v of hits) assert.equal(v, 'saas');
  assert.match(src, /wx\.setStorageSync\('tenantCode', 'saas'\)/);
});

test('T4 登录页仍强制选择租户，请求仍带租户头', () => {
  const src = read(LOGIN) + read(APP);
  assert.match(src, /if \(!selectedTenant\)/);
  assert.match(src, /app\.setTenantCode\(tenantCode\)/);
  assert.match(src, /'x-tenant-code': this\.globalData\.tenant_code \|\| this\.globalData\.tenantCode/);
});

test('T5 后端租户校验按 tenant_code + status=1 查库，客户端code必须匹配', () => {
  const src = read(TENANT_MW);
  assert.match(src, /FROM tenants WHERE tenant_code = \? AND status = 1/);
  assert.match(src, /req\.headers\['x-tenant-code'\]/);
});
