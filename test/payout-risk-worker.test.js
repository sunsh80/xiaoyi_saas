/**
 * test/payout-risk-worker.test.js
 * T5.2 风控扫描器 + T1.3 字段映射回归（T5.6 E2E 发现的真实 bug）。
 * 运行：node --test test/payout-risk-worker.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

const ROW = {
  id: 3, name: '伙伴A', code: 'partner_a', api_key: 'k', api_secret: 's',
  callback_url: 'https://a.example/cb', adapter_class: null,
  owner_tenant_id: 42, subscribed_events: '["order.completed"]', api_secret_next: 's2',
  funding_mch_ref: 'brand_42', credit_limit_cents: 10000, overdue_days: 7,
  rescue_after_days: 15, status: 2,
};

const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({
      getConnection: async () => ({
        execute: async () => [[ROW], []],
        release: () => {},
      }),
    }),
  }),
};

const ThirdPartyPlatform = require('../backend/models/ThirdPartyPlatform');
const Worker = require('../backend/services/PayoutRiskWorker');

test('T1.3 回归: findByApiKey 必须把 owner_tenant_id 等新字段映射到实例', async () => {
  const p = await ThirdPartyPlatform.findByApiKey('k');
  assert.equal(p.owner_tenant_id, 42, '漏映射会让 apiKeyAuth 判 PLATFORM_NOT_MIGRATED');
  assert.equal(p.credit_limit_cents, 10000);
  assert.equal(p.overdue_days, 7);
  assert.equal(p.rescue_after_days, 15);
  assert.equal(p.api_secret_next, 's2');
  assert.equal(p.status, 2);
});

test('T5.2 worker: start/stop 与扫描统计', async () => {
  let ticks = 0;
  let timerObj = null;
  const w = Worker.createWorker({
    intervalMs: 1000,
    scanFn: async () => ({ ok: true, suspended: ['partner_a'] }),
    setIntervalFn: (fn, ms) => { ticks = ms; timerObj = { fn, unref: () => {} }; return timerObj; },
    clearIntervalFn: () => { timerObj = null; },
  });
  assert.equal(w.start().started, true);
  assert.equal(ticks, 1000);
  assert.equal(w.start().started, false);
  const stats = await w.scan();
  assert.equal(stats.scans, 1);
  assert.equal(stats.suspended, 1);
  assert.equal(stats.lastError, null);
  assert.equal(w.isRunning(), true);
  assert.equal(w.stop().stopped, true);
  assert.equal(w.isRunning(), false);
});

test('T5.2 worker: 单轮异常隔离，不影响后续扫描', async () => {
  let n = 0;
  const w = Worker.createWorker({
    scanFn: async () => { n++; if (n === 1) throw new Error('DB down'); return { ok: true, suspended: [] }; },
  });
  const s1 = await w.scan();
  assert.equal(s1.lastError, 'DB down');
  const s2 = await w.scan();
  assert.equal(s2.scans, 2);
  assert.equal(s2.lastError, 'DB down'); // 保留最近错误供运维排查，不阻断后续
});

test('T5.2 worker: 服务返回失败码时统计可判定', async () => {
  const w = Worker.createWorker({ scanFn: async () => ({ ok: false, code: 'LEDGER_UNAVAILABLE' }) });
  const s = await w.scan();
  assert.equal(s.lastError, 'LEDGER_UNAVAILABLE');
  assert.equal(s.suspended, 0); // 不误记冻结数
});
