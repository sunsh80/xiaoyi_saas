/**
 * test/loading-report.test.js —— 装卸上报服务判据（阶段2 T8）
 * 覆盖：非第三方/非装卸跳过、幂等 event_id 确定性、签名口径、body 不含 status。
 * 运行：node --test test/loading-report.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

// stub 依赖：注入 axios / 模型，避免真实网络与 DB
const axiosPath = require.resolve('../backend/node_modules/axios');
const captured = [];
require.cache[axiosPath] = {
  id: axiosPath,
  filename: axiosPath,
  loaded: true,
  exports: {
    post: async (url, payload, config) => {
      captured.push({ url, payload, config });
      return { status: 200, data: { success: true, duplicate: false } };
    },
  },
};

const platformPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platformPath] = {
  id: platformPath,
  filename: platformPath,
  loaded: true,
  exports: {
    findByCode: async () => ({ api_secret: 'secret_loading_test', status: 1 }),
  },
};

const logPath = require.resolve('../backend/models/IncomingWebhookLog');
require.cache[logPath] = {
  id: logPath,
  filename: logPath,
  loaded: true,
  exports: { create: async () => ({}) },
};

const Service = require('../backend/services/LoadingReportService');

test('非第三方订单跳过上报', async () => {
  captured.length = 0;
  const res = await Service.reportCompleted({ source: 'app', is_loading: 1, order_no: 'XY1' });
  assert.deepStrictEqual(res, { ok: true, skipped: true });
  assert.strictEqual(captured.length, 0);
});

test('第三方但 is_loading=false 跳过', async () => {
  captured.length = 0;
  const res = await Service.reportCompleted({
    source: 'third_party',
    is_loading: 0,
    order_no: 'XY2',
  });
  assert.strictEqual(res.skipped, true);
  assert.strictEqual(captured.length, 0);
});

test('正常上报：签名口径正确、body 不含 status、event_id 确定性', async () => {
  captured.length = 0;
  const order = {
    source: 'third_party',
    is_loading: 1,
    order_no: 'XY2607261015001',
    third_party_order_no: 'ORD-TEST-001',
    assignee_user_id: 7,
    id: 1,
    stop_point_id: 51,
  };
  const res = await Service.reportCompleted(order, ['https://example.com/a.png']);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(captured.length, 1);

  const { payload, config } = captured[0];
  assert.strictEqual(payload.event_type, 'loading.completed');
  assert.strictEqual(payload.third_party_order_no, 'ORD-TEST-001');
  assert.strictEqual(payload.stop_point_id, 51, '站点级逐点回传须带 stop_point_id');
  assert.ok(!('status' in payload), '上报 body 禁止携带 status');
  assert.deepStrictEqual(payload.evidence_urls, ['https://example.com/a.png']);
  assert.match(payload.completed_at, /\+08:00$/);
  assert.strictEqual(config.headers['X-Event-ID'], 'XY2607261015001_loading_completed');

  // 签名 = sha256(HMAC(secret, `${timestamp}.${JSON.stringify(payload)}`))
  const ts = config.headers['X-Timestamp'];
  const expected =
    'sha256=' +
    crypto
      .createHmac('sha256', 'secret_loading_test')
      .update(`${ts}.${JSON.stringify(payload)}`)
      .digest('hex');
  assert.strictEqual(config.headers['X-Signature'], expected);
});

test('订单级装卸（无 stop_point_id）回传字段落 null，不阻断', async () => {
  captured.length = 0;
  const res = await Service.reportCompleted({
    source: 'third_party',
    is_loading: 1,
    order_no: 'XY-NO-SITE',
    third_party_order_no: 'ORD-NO-SITE',
    assignee_user_id: 7,
    id: 2,
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(captured[0].payload.stop_point_id, null);
});

test('第三方建单 stop_point_id 归一化：正整数/纯数字字符串通过，脏值落 null', () => {
  const normalize = require('../backend/controllers/ThirdPartyOrderController').normalizeStopPointId;
  assert.strictEqual(normalize(51), 51);
  assert.strictEqual(normalize('51'), 51);
  assert.strictEqual(normalize(' 51 '), 51);
  assert.strictEqual(normalize('abc'), null);
  assert.strictEqual(normalize(0), null);
  assert.strictEqual(normalize(-1), null);
  assert.strictEqual(normalize(1.5), null);
  assert.strictEqual(normalize(true), null);
  assert.strictEqual(normalize(null), null);
  assert.strictEqual(normalize(undefined), null);
});
