/**
 * test/callback-retry-dead-letter.test.js
 * T3.3 投递失败退避与死信：3 次失败后 status=failed，next_retry_at 正确设置。
 * 独立文件：必须在 require StatusCallbackService 之前 stub OrderCallback。
 * 运行：node --test test/callback-retry-dead-letter.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

let fakeCb = {
  id: 1, status: 'pending', callback_url: 'https://cb.example.com',
  retry_count: 0, payload: { event_type: 'order.completed', _eventId: 'e1', _platformCode: 'partner_a' },
};
const updates = [];

const cbPath = require.resolve('../backend/models/OrderCallback');
require.cache[cbPath] = {
  id: cbPath, filename: cbPath, loaded: true,
  exports: {
    create: async () => 1,
    findById: async () => ({ ...fakeCb }),
    update: async (id, d) => {
      updates.push(d);
      if (d.status) fakeCb.status = d.status;
      if (d.retry_count !== undefined) fakeCb.retry_count = d.retry_count;
      if (d.next_retry_at !== undefined) fakeCb.next_retry_at = d.next_retry_at;
    },
    findPendingRetries: async () => [],
  },
};

const platPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platPath] = {
  id: platPath, filename: platPath, loaded: true,
  exports: { findByCode: async () => ({ code: 'partner_a', api_secret: 'sec', status: 1 }) },
};

const Svc = require('../backend/services/StatusCallbackService');
const failHttp = { post: async () => ({ status: 500, data: { error: 'down' } }) };

test('T3.3: 投递失败 → retry_count+1 + 退避；3 次后死信', async () => {
  let r = await Svc.deliver(1, failHttp);
  assert.equal(r.ok, false);
  assert.equal(fakeCb.retry_count, 1);
  assert.equal(fakeCb.status, 'pending');
  assert.ok(fakeCb.next_retry_at, '应设退避时间');

  r = await Svc.deliver(1, failHttp);
  assert.equal(fakeCb.retry_count, 2);
  assert.equal(fakeCb.status, 'pending');

  r = await Svc.deliver(1, failHttp);
  assert.equal(fakeCb.retry_count, 3);
  assert.equal(fakeCb.status, 'failed', '3 次后死信');
  assert.equal(r.dead, true);
});

test('T3.3: 已 success 的回调重复投递 → duplicate 跳过', async () => {
  fakeCb = { ...fakeCb, status: 'success' };
  const r = await Svc.deliver(1, failHttp);
  assert.equal(r.ok, true);
  assert.equal(r.duplicate, true);
});
