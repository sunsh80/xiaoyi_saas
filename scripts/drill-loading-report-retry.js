#!/usr/bin/env node
/**
 * 演练：装卸完成上报的重试 500 注入 + 出站日志可见性（B1，不连真网、不连库、不碰钱）
 *
 * 实测 LoadingReportService.reportCompleted 的既有纪律：
 *   · 失败重试 3 次指数退避（RETRY_DELAYS_MS = [1000, 2000, 4000]）
 *   · 每次重试 payload / X-Event-ID / 签名口径不变（确定性幂等）
 *   · 最终成功 → 出站日志 success；全失败 → 日志 failed 且 error_message 带 HTTP 500
 *   · 不发钱、不改订单 status
 *
 * 运行：node scripts/drill-loading-report-retry.js
 */
'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');

const SECRET = 'drill_only_secret_not_real';
let responses = [];
const calls = [];
const logRows = [];

// stub axios（真实网络零调用）
const axiosPath = require.resolve('../backend/node_modules/axios');
require.cache[axiosPath] = {
  id: axiosPath,
  filename: axiosPath,
  loaded: true,
  exports: {
    post: async (url, payload, config) => {
      calls.push({
        url,
        payload,
        config,
        at: Date.now(),
        raw: JSON.stringify(payload),
      });
      const next = responses.shift();
      return next || { status: 200, data: { success: true, duplicate: false } };
    },
  },
};

const platformPath = require.resolve('../backend/models/ThirdPartyPlatform');
require.cache[platformPath] = {
  id: platformPath,
  filename: platformPath,
  loaded: true,
  exports: { findByCode: async () => ({ api_secret: SECRET, status: 1 }) },
};

const logPath = require.resolve('../backend/models/IncomingWebhookLog');
require.cache[logPath] = {
  id: logPath,
  filename: logPath,
  loaded: true,
  exports: {
    create: async row => {
      logRows.push(row);
      return { id: logRows.length };
    },
  },
};

const userPath = require.resolve('../backend/models/User');
require.cache[userPath] = {
  id: userPath,
  filename: userPath,
  loaded: true,
  exports: { findById: async () => ({ id: 7, openid: 'oDrillWorker' }) },
};

const Service = require('../backend/services/LoadingReportService');
const order = {
  source: 'third_party',
  is_loading: 1,
  order_no: 'XY-DRILL-RETRY-001',
  third_party_order_no: 'ORD-DRILL-RETRY-001',
  assignee_user_id: 7,
  id: 1,
  stop_point_id: 51,
};

let checks = 0;
function check(label, fn) {
  fn();
  checks++;
  console.log(`  ✅ ${label}`);
}

async function main() {
  console.log('=== 场景 A：500 → 500 → 200，第 3 次成功 ===');
  calls.length = 0;
  logRows.length = 0;
  responses = [
    { status: 500, data: { success: false, message: 'INJECTED_500_1' } },
    { status: 500, data: { success: false, message: 'INJECTED_500_2' } },
    { status: 200, data: { success: true, duplicate: false } },
  ];
  const a = await Service.reportCompleted(order, ['https://example.com/a.png']);
  check('3 次调用后成功，返回 ok=true', () => {
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(a.ok, true);
  });
  check('退避间隔约 1s / 2s（RETRY_DELAYS_MS 前两档）', () => {
    const d1 = calls[1].at - calls[0].at;
    const d2 = calls[2].at - calls[1].at;
    assert.ok(d1 >= 900 && d1 < 2500, `第一次退避 ${d1}ms`);
    assert.ok(d2 >= 1800 && d2 < 3500, `第二次退避 ${d2}ms`);
  });
  check('重试 payload / eventId / 签名口径不变（确定性幂等）', () => {
    assert.ok(calls.every(c => c.raw === calls[0].raw));
    assert.ok(calls.every(c => c.config.headers['X-Event-ID'] === calls[0].config.headers['X-Event-ID']));
    assert.ok(calls.every(c => c.config.headers['X-Signature'] === calls[0].config.headers['X-Signature']));
  });
  check('签名 = sha256(HMAC(secret, timestamp.rawBody))', () => {
    const c = calls[0];
    const expected =
      'sha256=' +
      crypto
        .createHmac('sha256', SECRET)
        .update(`${c.config.headers['X-Timestamp']}.${c.raw}`)
        .digest('hex');
    assert.strictEqual(c.config.headers['X-Signature'], expected);
  });
  check('出站日志落 success 一条，eventId 与上报一致', () => {
    assert.strictEqual(logRows.length, 1);
    assert.strictEqual(logRows[0].processing_status, 'success');
    assert.strictEqual(logRows[0].event_id, calls[0].config.headers['X-Event-ID']);
  });

  console.log('=== 场景 B：连续 4 次 500，全失败 ===');
  calls.length = 0;
  logRows.length = 0;
  responses = Array.from({ length: 4 }, (_, i) => ({
    status: 500,
    data: { success: false, message: `INJECTED_500_${i + 1}` },
  }));
  const b = await Service.reportCompleted({ ...order, order_no: 'XY-DRILL-RETRY-002' });
  check('4 次调用后返回 ok=false，error 带 HTTP 500', () => {
    assert.strictEqual(calls.length, 4);
    assert.strictEqual(b.ok, false);
    assert.match(b.error, /HTTP 500/);
  });
  check('三档退避均生效（约 1s / 2s / 4s）', () => {
    const ds = [1, 2, 3].map(i => calls[i].at - calls[i - 1].at);
    assert.ok(ds[0] >= 900 && ds[0] < 2500, `d1=${ds[0]}`);
    assert.ok(ds[1] >= 1800 && ds[1] < 3500, `d2=${ds[1]}`);
    assert.ok(ds[2] >= 3800 && ds[2] < 6000, `d3=${ds[2]}`);
  });
  check('出站日志落 failed 一条，error_message 保留最后一次失败', () => {
    assert.strictEqual(logRows.length, 1);
    assert.strictEqual(logRows[0].processing_status, 'failed');
    assert.match(logRows[0].error_message, /HTTP 500/);
  });

  console.log('=== 场景 C：非第三方 / 非装卸跳过，不上报不落日志 ===');
  calls.length = 0;
  logRows.length = 0;
  const c1 = await Service.reportCompleted({ source: 'app', is_loading: 1, order_no: 'X' });
  const c2 = await Service.reportCompleted({ source: 'third_party', is_loading: 0, order_no: 'Y' });
  check('两类跳过均不触发 HTTP 与出站日志', () => {
    assert.strictEqual(c1.skipped, true);
    assert.strictEqual(c2.skipped, true);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(logRows.length, 0);
  });

  console.log(`\n========== 重试 500 注入演练：通过 ${checks} / 失败 0 ==========`);
}

main().catch(e => {
  console.error('演练失败:', e && e.message);
  process.exitCode = 1;
});
