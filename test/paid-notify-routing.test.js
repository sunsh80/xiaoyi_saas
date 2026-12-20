/**
 * test/paid-notify-routing.test.js
 * T4.3 paid 回执按品牌路由：SaaS 旧串双轨 / 第三方 v2 + 平台 URL。
 * 独立文件：require SaasPayoutNotifier 前 stub 依赖。
 * 运行：node --test test/paid-notify-routing.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const Sign = require('../backend/utils/webhookSign');

const posts = [];
let brand = 42; // 默认第三方品牌

const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({
      getConnection: async () => ({
        execute: async (sql, params) => {
          if (/FROM payout_obligations/.test(sql)) return [[{ brand_tenant_id: brand }], []];
          if (/FROM third_party_platforms/.test(sql)) {
            const code = Number(params[0]) === 76 ? 'saas' : 'partner_a';
            return [[{
              code, api_secret: code === 'saas' ? 'saas_sec' : 'partner_sec',
              api_secret_next: null,
              callback_url: code === 'saas' ? 'https://saas.example.com' : 'https://partner.example.com/paid',
              status: 1,
            }], []];
          }
          return [[], []];
        },
        release: () => {},
      }),
    }),
  }),
};

const Notifier = require('../backend/services/webhook/SaasPayoutNotifier');
const mockHttp = {
  post: async (url, body, cfg) => { posts.push({ url, body, cfg }); return { status: 200, data: { success: true } }; },
};

test('T4.3: 第三方品牌 → 平台 callback_url + v2 签名', async () => {
  posts.length = 0; brand = 42;
  const r = await Notifier.notifyPaid({ outBillNo: 'B1', pointKeys: ['XY001-51-order'] }, mockHttp);
  assert.equal(r.ok, true);
  assert.equal(posts[0].url, 'https://partner.example.com/paid');
  const h = posts[0].cfg.headers;
  const expected = Sign.sign('partner_sec', h['X-Timestamp'], h['X-Event-ID'], posts[0].body);
  assert.equal(h['X-Signature'], expected, '第三方必须 v2 签名');
});

test('T4.3: SaaS 品牌(76) → 旧 URL + 旧签名（双轨）', async () => {
  posts.length = 0; brand = 76;
  const r = await Notifier.notifyPaid({ outBillNo: 'B2', pointKeys: ['XY002-51-order'] }, mockHttp);
  assert.equal(r.ok, true);
  assert.ok(posts[0].url.includes('api.ifyes.top'), 'SaaS 仍走旧 URL');
  const h = posts[0].cfg.headers;
  const expected = 'sha256=' + require('crypto').createHmac('sha256', 'saas_sec')
    .update(`${h['X-Timestamp']}.${posts[0].body}`).digest('hex');
  assert.equal(h['X-Signature'], expected, 'SaaS 必须旧签名串');
});
