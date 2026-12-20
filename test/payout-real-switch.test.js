/**
 * test/payout-real-switch.test.js
 * T4.4 出金双开关：全局 XIAOYI_PAYOUT_REAL + 按品牌 dry_run，任一关闭即演练不发真钱。
 * 纯源码静态 + executeTransfer 行为测试（stub 依赖）。
 * 运行：node --test test/payout-real-switch.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// 静态：schema 默认 dry_run=1
test('T4.4: 商户配置表按品牌且 dry_run 默认 1（新接入演练）', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../scripts/migrations/007_create_payout_ledger.sql'), 'utf8');
  assert.ok(/dry_run TINYINT NOT NULL DEFAULT 1/.test(sql), 'dry_run 必须默认 1');
  assert.ok(/brand_tenant_id/.test(sql), '必须按品牌路由');
});

// 行为：stub loadConfig + https，验证双开关
const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({
      getConnection: async () => ({
        execute: async () => [[{
          brand_tenant_id: 42, mch_id: 'M1', app_id: 'A1', serial_no: 'S1',
          api_v3_key_ref: 'WECHAT_API_V3_KEY', dry_run: 1, status: 1,
          payout_channel: 'xiaoyi', ready: true,
        }], []],
        release: () => {},
      }),
    }),
  }),
};

const Svc = require('../backend/services/MchTransferService');

test('T4.4: 全局开关关 → dry_run 回放，不调微信', async () => {
  const prev = process.env.XIAOYI_PAYOUT_REAL;
  delete process.env.XIAOYI_PAYOUT_REAL;
  const r = await Svc.executeTransfer({ brandTenantId: 42, outBillNo: 'B1', amountCents: 100,
    receiver: { type: 'authorization_id', ref: 'AUTH001' } });
  process.env.XIAOYI_PAYOUT_REAL = prev;
  assert.equal(r.ok, true);
  assert.equal(r.dry_run, true);
});

test('T4.4: 品牌 dry_run=1 即使全局开 → 仍演练', async () => {
  const prev = process.env.XIAOYI_PAYOUT_REAL;
  process.env.XIAOYI_PAYOUT_REAL = 'true';
  const r = await Svc.executeTransfer({ brandTenantId: 42, outBillNo: 'B2', amountCents: 100,
    receiver: { type: 'authorization_id', ref: 'AUTH001' } });
  process.env.XIAOYI_PAYOUT_REAL = prev;
  assert.equal(r.ok, true);
  assert.equal(r.dry_run, true, '品牌 dry_run=1 应拦截');
});
