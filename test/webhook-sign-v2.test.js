/**
 * test/webhook-sign-v2.test.js
 * T3.1 统一签名 v2：签名/验签、防重放、双向时间戳、原始 body、密钥轮换。
 * 运行：node --test test/webhook-sign-v2.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const Sign = require('../backend/utils/webhookSign');

const SECRET = 'test_secret';
const NOW = () => String(Math.floor(Date.now() / 1000));

test('T3.1: 正常签名/验签通过', () => {
  const ts = NOW(), evt = 'evt_001', body = '{"a":1}';
  const sig = Sign.sign(SECRET, ts, evt, body);
  assert.ok(sig.startsWith('sha256='));
  assert.equal(Sign.verify({ secret: SECRET, timestamp: ts, eventId: evt, rawBody: body, signature: sig }).ok, true);
});

test('T3.1: 篡改 body → SIGNATURE_MISMATCH', () => {
  const ts = NOW(), evt = 'evt_002';
  const sig = Sign.sign(SECRET, ts, evt, '{"a":1}');
  const r = Sign.verify({ secret: SECRET, timestamp: ts, eventId: evt, rawBody: '{"a":2}', signature: sig });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SIGNATURE_MISMATCH');
});

test('T3.1: 篡改 eventId（重放换 id）→ SIGNATURE_MISMATCH', () => {
  const ts = NOW();
  const sig = Sign.sign(SECRET, ts, 'evt_003', '{}');
  const r = Sign.verify({ secret: SECRET, timestamp: ts, eventId: 'evt_004', rawBody: '{}', signature: sig });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SIGNATURE_MISMATCH');
});

test('T3.1: 时间戳太旧 → TIMESTAMP_TOO_OLD', () => {
  const ts = String(Math.floor(Date.now() / 1000) - 400);
  const sig = Sign.sign(SECRET, ts, 'evt_005', '{}');
  const r = Sign.verify({ secret: SECRET, timestamp: ts, eventId: 'evt_005', rawBody: '{}', signature: sig });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TIMESTAMP_TOO_OLD');
});

test('T3.1: 时间戳太新（未来）→ TIMESTAMP_TOO_NEW', () => {
  const ts = String(Math.floor(Date.now() / 1000) + 400);
  const sig = Sign.sign(SECRET, ts, 'evt_006', '{}');
  const r = Sign.verify({ secret: SECRET, timestamp: ts, eventId: 'evt_006', rawBody: '{}', signature: sig });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TIMESTAMP_TOO_NEW');
});

test('T3.1: 密钥轮换——接收端配置 secretNext 时可验新密钥签的', () => {
  const ts = NOW(), evt = 'evt_007';
  const newSig = Sign.sign('NEW_SECRET', ts, evt, '{}');
  const r = Sign.verify({
    secret: 'OLD_SECRET', secretNext: 'NEW_SECRET', timestamp: ts, eventId: evt, rawBody: '{}',
    signature: newSig,
  });
  assert.equal(r.ok, true);
  // 未配置 secretNext 时拒绝
  const r2 = Sign.verify({
    secret: 'OLD_SECRET', timestamp: ts, eventId: evt, rawBody: '{}', signature: newSig,
  });
  assert.equal(r2.ok, false);
});

test('T3.1: body 超 256KB → BODY_TOO_LARGE', () => {
  const ts = NOW(), evt = 'evt_008';
  const big = 'x'.repeat(256 * 1024 + 1);
  const sig = Sign.sign(SECRET, ts, evt, big);
  const r = Sign.verify({ secret: SECRET, timestamp: ts, eventId: evt, rawBody: big, signature: sig });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BODY_TOO_LARGE');
});

test('T3.1: 签名格式与旧串不同（eventId 进签名）', () => {
  const ts = '1700000000', evt = 'evt_009', body = '{}';
  const v2 = Sign.sign(SECRET, ts, evt, body);
  const old = 'sha256=' + crypto.createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex');
  assert.notEqual(v2, old, 'v2 必须含 eventId，不能与旧串相同');
});

test('发送端切换开关：useV2 默认关，置 1 才切 v2（不抢跑）', () => {
  assert.equal(Sign.useV2({}), false);
  assert.equal(Sign.useV2({ XIAOYI_WEBHOOK_SIGN_V2: '0' }), false);
  assert.equal(Sign.useV2({ XIAOYI_WEBHOOK_SIGN_V2: '1' }), true);
});
