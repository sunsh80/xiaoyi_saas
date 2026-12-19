/**
 * test/status-callback.test.js
 * T3.2 状态回调：四事件入队 + 签名 v2 + 普通订单跳过 + secret 不落 payload。
 * 运行：node --test test/status-callback.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

const captured = { callbacks: [], posts: [], updates: [] };

// stub OrderCallback
const cbPath = require.resolve('../backend/models/OrderCallback');
require.cache[cbPath] = {
  id: cbPath, filename: cbPath, loaded: true,
  exports: {
    create: async d => { captured.callbacks.push(d); return 1; },
    findById: async () => ({
      id: 1, status: 'pending', callback_url: 'https://cb.example.com',
      retry_count: 0, payload: captured.callbacks[0] && captured.callbacks[0].payload,
    }),
    update: async (id, d) => { captured.updates.push(d); },
  },
};

// stub ThirdPartyPlatform
const platPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platPath] = {
  id: platPath, filename: platPath, loaded: true,
  exports: {
    findByCode: async () => ({ code: 'partner_a', api_secret: 'sec', callback_url: 'https://cb.example.com', status: 1 }),
  },
};

// 注入式 HTTP mock（StatusCallbackService 支持传入 httpClient）
const mockHttp = {
  post: async (url, payload, cfg) => {
    captured.posts.push({ url, payload, cfg });
    return { status: 200, data: {} };
  },
};

const Svc = require('../backend/services/StatusCallbackService');
const Sign = require('../backend/utils/webhookSign');

function reset() {
  captured.callbacks = []; captured.posts = []; captured.updates = [];
}

const order = {
  id: 100, order_no: 'XY001', source: 'third_party',
  source_platform_code: 'partner_a', third_party_order_no: 'TP001',
  callback_url: null, status: 'assigned',
};

test('T3.2: 四事件均可入队并投递', async () => {
  for (const evt of ['order.assigned', 'order.in_progress', 'order.completed', 'order.cancelled']) {
    reset();
    const r = await Svc.enqueue(order, evt, { foo: 'bar' }, mockHttp);
    assert.equal(r.ok, true, `${evt} 应投递成功`);
    assert.equal(captured.callbacks.length, 1);
    assert.equal(captured.callbacks[0].event_type, evt);
    assert.equal(captured.posts.length, 1);
    assert.equal(captured.posts[0].payload.event_type, evt);
  }
});

test('T3.2: 签名用 v2（eventId 进签名），headers 齐全', () => {
  const post = captured.posts[0];
  const h = post.cfg.headers;
  assert.ok(h['X-Timestamp'], '缺 X-Timestamp');
  assert.ok(h['X-Event-ID'], '缺 X-Event-ID');
  assert.ok(h['X-Signature'] && h['X-Signature'].startsWith('sha256='), '缺 v2 签名');
  const rawBody = JSON.stringify(post.payload);
  const expected = Sign.sign('sec', h['X-Timestamp'], h['X-Event-ID'], rawBody);
  assert.equal(h['X-Signature'], expected, '签名必须是 v2');
});

test('T3.2: secret 不落进 payload', () => {
  const p = captured.callbacks[0].payload;
  assert.equal(JSON.stringify(p).includes('sec'), false);
  assert.equal(JSON.stringify(p).includes('api_secret'), false);
});

test('T3.2: 普通订单（非 third_party）跳过', async () => {
  reset();
  const r = await Svc.enqueue({ ...order, source: 'app' }, 'order.completed', {}, mockHttp);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'NOT_THIRD_PARTY');
  assert.equal(captured.callbacks.length, 0);
});

test('T3.2: 无来源平台跳过', async () => {
  reset();
  const r = await Svc.enqueue({ ...order, source_platform_code: null }, 'order.completed', {}, mockHttp);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'NO_SOURCE_PLATFORM');
});
