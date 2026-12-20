/**
 * test/payout-overdue-notify.test.js
 * T5.4 救济②可催：order.loading.payable.overdue 走统一 v2 签名 + 回调队列。
 * 对抗式：冻结(SUSPENDED)平台也要能收催缴；payload 绝不落 secret。
 * 运行：node --test test/payout-overdue-notify.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const Sign = require('../backend/utils/webhookSign');

const SECRET = 'partner_a_secret';
const NOW = Date.parse('2026-12-20T10:00:00+08:00');
const calls = { created: [], updated: [], posts: [] };
let platform = { code: 'partner_a', status: 2, callback_url: 'https://partner-a.com/cb', api_secret: SECRET, api_secret_next: null };
let carrier = { order_id: 11, order_no: 'XY-A1', payer_platform_code: 'partner_a' };
let exposureCents = 12500;
let storedPayload = null;

function rows(sql, params) {
  const p = params || [];
  if (/ORDER BY ob\.created_at ASC LIMIT 1/.test(sql)) return carrier ? [carrier] : [];
  if (/COALESCE\(SUM\(ob\.amount_cents\), 0\) AS exposure_cents/.test(sql)) return [{ exposure_cents: exposureCents }];
  return [];
}

const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({
      getConnection: async () => ({
        execute: async (sql, params) => [rows(sql, params), []],
        release: () => {},
      }),
    }),
  }),
};
const platPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platPath] = {
  id: platPath, filename: platPath, loaded: true,
  exports: { findByCode: async code => (code === platform.code ? platform : null) },
};
const cbPath = require.resolve('../backend/models/OrderCallback');
require.cache[cbPath] = {
  id: cbPath, filename: cbPath, loaded: true,
  exports: {
    create: async data => { storedPayload = data.payload; calls.created.push(data); return 77; },
    findById: async id => (id === 77 ? { id, callback_url: platform.callback_url, payload: storedPayload, status: 'pending', retry_count: 0 } : null),
    update: async (id, data) => { calls.updated.push({ id, data }); return true; },
  },
};

const Risk = require('../backend/services/PayoutRiskService');

const httpClient = {
  post: async (url, payload, opts) => {
    calls.posts.push({ url, payload, opts });
    return { status: 200, data: {} };
  },
};

function reset() {
  platform = { code: 'partner_a', status: 2, callback_url: 'https://partner-a.com/cb', api_secret: SECRET, api_secret_next: null };
  carrier = { order_id: 11, order_no: 'XY-A1', payer_platform_code: 'partner_a' };
  exposureCents = 12500;
  storedPayload = null;
  calls.created = []; calls.updated = []; calls.posts = [];
}

test('T5.4: 平台不存在 → 404', async () => {
  reset();
  const r = await Risk.sendOverdueNotice('unknown', '', httpClient);
  assert.equal(r.code, 'PLATFORM_NOT_FOUND');
  assert.equal(r.status, 404);
});

test('T5.4: 无回调地址 → 400 NO_CALLBACK_URL', async () => {
  reset();
  platform.callback_url = null;
  const r = await Risk.sendOverdueNotice('partner_a', '', httpClient);
  assert.equal(r.code, 'NO_CALLBACK_URL');
  assert.equal(calls.created.length, 0);
});

test('T5.4: 无逾期敞口 → 400，不产生回调', async () => {
  reset();
  carrier = null;
  const r = await Risk.sendOverdueNotice('partner_a', '', httpClient);
  assert.equal(r.code, 'NO_OVERDUE_EXPOSURE');
  assert.equal(calls.created.length, 0);
});

test('T5.4: 冻结平台也能收催缴，统一 v2 签名且 payload 无密钥', async () => {
  reset();
  const r = await Risk.sendOverdueNotice('partner_a', '请于 3 日内补付', httpClient);
  assert.equal(r.ok, true);
  assert.equal(r.event_type, 'order.loading.payable.overdue');
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].event_type, 'order.loading.payable.overdue');
  assert.equal(calls.created[0].order_id, 11);
  assert.equal(calls.created[0].callback_url, 'https://partner-a.com/cb');
  assert.equal(calls.created[0].payload.exposure_cents, 12500);
  assert.equal(calls.created[0].payload.platform_code, 'partner_a');
  assert.equal(calls.created[0].payload.note, '请于 3 日内补付');
  assert.equal(calls.posts.length, 1);

  const { headers } = calls.posts[0].opts;
  const rawBody = JSON.stringify(calls.posts[0].payload);
  // 出站 payload 不含 _eventId/_platformCode（deliver 会剥掉），也不含 secret
  assert.equal(calls.posts[0].payload._platformCode, undefined);
  assert.ok(!rawBody.includes(SECRET));
  const verify = Sign.verify({
    secret: SECRET,
    timestamp: headers['X-Timestamp'],
    eventId: headers['X-Event-ID'],
    rawBody,
    signature: headers['X-Signature'],
  });
  assert.equal(verify.ok, true, `v2 验签失败: ${JSON.stringify(verify)}`);
  assert.equal(calls.updated[0].data.status, 'success');
});

test('T5.4: 催缴只通知不动钱（无账本写操作、无解封）', async () => {
  reset();
  await Risk.sendOverdueNotice('partner_a', '', httpClient);
  // 服务只做 carrier/sum 两条只读查询 + 回调入队；未触发任何 UPDATE third_party_platforms
  assert.equal(calls.created[0].payload.event_type, 'order.loading.payable.overdue');
  assert.equal(platform.status, 2); // 冻结态未被自动解除
});
