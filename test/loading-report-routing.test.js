/**
 * test/loading-report-routing.test.js
 * T3.4 完单回执按平台路由：SaaS 双轨旧签名 / 第三方 v2 签名 + 平台 URL。
 * 独立文件：require LoadingReportService 前 stub 依赖。
 * 运行：node --test test/loading-report-routing.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

const posts = [];
const platformByCode = {
  saas: { code: 'saas', api_secret: 'saas_sec', callback_url: 'https://saas.example.com', status: 1 },
  partner_a: { code: 'partner_a', api_secret: 'partner_sec', callback_url: 'https://partner.example.com/cb', status: 1 },
};
let currentCode = 'saas';

// stub ThirdPartyPlatform
const platPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platPath] = {
  id: platPath, filename: platPath, loaded: true,
  exports: { findByCode: async code => platformByCode[code] || null },
};
// stub User（resolveWorkerOpenid）
const userPath = require.resolve('../backend/models/User');
require.cache[userPath] = {
  id: userPath, filename: userPath, loaded: true,
  exports: { findById: async () => ({ openid: 'oXXX' }) },
};
// stub IncomingWebhookLog
const logPath = require.resolve('../backend/models/IncomingWebhookLog');
require.cache[logPath] = {
  id: logPath, filename: logPath, loaded: true,
  exports: { create: async () => ({}) },
};
// 注入式 HTTP mock（reportCompleted 支持传入 httpClient）
const mockHttp = {
  post: async (url, payload, cfg) => { posts.push({ url, payload, cfg }); return { status: 200, data: { success: true } }; },
};

const Svc = require('../backend/services/LoadingReportService');
const Sign = require('../backend/utils/webhookSign');

const order = {
  id: 1, order_no: 'XY001', source: 'third_party', is_loading: 1,
  third_party_order_no: 'TP001', stop_point_id: 51, point_kind: 'pickup',
  assignee_user_id: 7, source_platform_code: 'saas',
};

test('T3.4: SaaS 派单 → 旧签名 + 旧 URL（双轨不中断）', async () => {
  posts.length = 0;
  const r = await Svc.reportCompleted({ ...order, source_platform_code: 'saas' }, [], mockHttp);
  assert.equal(r.ok, true);
  assert.equal(posts.length, 1);
  assert.ok(posts[0].url.includes('api.ifyes.top'), 'SaaS 仍走旧 URL');
  const h = posts[0].cfg.headers;
  const ts = h['X-Timestamp'];
  const expected = 'sha256=' + require('crypto').createHmac('sha256', 'saas_sec')
    .update(`${ts}.${JSON.stringify(posts[0].payload)}`).digest('hex');
  assert.equal(h['X-Signature'], expected, 'SaaS 必须旧签名串');
});

test('T3.4: 第三方派单 → v2 签名 + 平台 callback_url', async () => {
  posts.length = 0;
  const r = await Svc.reportCompleted({ ...order, source_platform_code: 'partner_a' }, [], mockHttp);
  assert.equal(r.ok, true);
  assert.equal(posts[0].url, 'https://partner.example.com/cb', '走平台自己的 URL');
  const h = posts[0].cfg.headers;
  const expected = Sign.sign('partner_sec', h['X-Timestamp'], h['X-Event-ID'], JSON.stringify(posts[0].payload));
  assert.equal(h['X-Signature'], expected, '第三方必须 v2 签名');
});

test('T3.4: 未设置 source_platform_code → 默认 SaaS 双轨', async () => {
  posts.length = 0;
  const r = await Svc.reportCompleted({ ...order, source_platform_code: null }, [], mockHttp);
  assert.equal(r.ok, true);
  assert.ok(posts[0].url.includes('api.ifyes.top'));
});

test('发布顺序红线②：XIAOYI_WEBHOOK_SIGN_V2=1 后 SaaS 也用 v2 签名（URL 不变）', async () => {
  const saved = process.env.XIAOYI_WEBHOOK_SIGN_V2;
  process.env.XIAOYI_WEBHOOK_SIGN_V2 = '1';
  try {
    posts.length = 0;
    const r = await Svc.reportCompleted({ ...order, source_platform_code: 'saas' }, [], mockHttp);
    assert.equal(r.ok, true);
    assert.ok(posts[0].url.includes('api.ifyes.top'), '开关不得改变 SaaS 旧 URL');
    const h = posts[0].cfg.headers;
    const expected = Sign.sign('saas_sec', h['X-Timestamp'], h['X-Event-ID'], JSON.stringify(posts[0].payload));
    assert.equal(h['X-Signature'], expected, '开关打开后 SaaS 必须 v2 签名串');
  } finally {
    if (saved === undefined) delete process.env.XIAOYI_WEBHOOK_SIGN_V2;
    else process.env.XIAOYI_WEBHOOK_SIGN_V2 = saved;
  }
});
