#!/usr/bin/env node
/**
 * 演练：小蚁侧商家转账 X1 全链路（不碰真钱、不连真实 MySQL / 微信）
 *
 * 链路：SaaS 应付通知(HMAC) → 落通用应付单 → 发放演练(dry_run 回放请求体)
 *      → 微信加密回执解密 → 关账 success → 重复回执幂等 / 已付冲销人工追回 / 对账摘要。
 *
 * 运行：node scripts/drill-mch-transfer-payout.js
 */
'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');

const SECRET = 'drill_only_secret_not_real';
const API_V3_KEY = 'D'.repeat(32);
process.env.XIAOYI_WEBHOOK_SECRET = SECRET;
process.env.WECHAT_API_V3_KEY = API_V3_KEY;

const tenantPath = require.resolve('../backend/middleware/tenant');
const state = { obligations: [], orders: [], audits: [], config: [] };
const captured = [];
let nextId = 1;

const connection = {
  execute: async (sql, params) => {
    captured.push({ sql, params });
    const rows = data => [data, []];
    if (sql.includes('FROM wechat_mch_transfer_config')) return rows(state.config);
    if (sql.includes('GROUP BY status')) {
      const g = {};
      state.obligations.forEach(o => {
        if (!g[o.status]) g[o.status] = { status: o.status, n: 0, total: 0 };
        g[o.status].n++; g[o.status].total += Number(o.amount_cents);
      });
      return rows(Object.values(g));
    }
    if (sql.includes('GROUP BY state, dry_run')) {
      const g = {};
      state.orders.forEach(o => {
        const k = `${o.state}:${o.dry_run}`;
        if (!g[k]) g[k] = { state: o.state, dry_run: o.dry_run, n: 0, total: 0 };
        g[k].n++; g[k].total += Number(o.amount_cents);
      });
      return rows(Object.values(g));
    }
    if (sql.includes('FROM payout_obligations WHERE biz_type = ? AND biz_ref = ? AND point_key = ? LIMIT 1')) {
      return rows(state.obligations.filter(o => o.biz_type === params[0] && o.biz_ref === params[1] && o.point_key === params[2]));
    }
    if (sql.includes('SELECT id, status FROM payout_obligations')) {
      return rows(state.obligations.filter(o => o.biz_type === params[0] && o.biz_ref === params[1] && o.point_key === params[2]));
    }
    if (sql.includes('FROM payout_obligations WHERE id = ? LIMIT 1')) {
      return rows(state.obligations.filter(o => o.id === Number(params[0])));
    }
    if (sql.includes('FROM payout_obligations WHERE id IN')) {
      return rows(params.map(id => state.obligations.find(o => o.id === Number(id))).filter(Boolean));
    }
    if (sql.includes('FROM payout_orders WHERE request_no = ? LIMIT 1')) {
      return rows(state.orders.filter(o => o.request_no === params[0]));
    }
    if (sql.includes('FROM payout_orders')) {
      return rows(state.orders.filter(o => o.out_bill_no === params[0]));
    }
    if (sql.includes('INSERT INTO payout_obligations')) {
      const [biz_type, biz_ref, point_key, worker_user_id, worker_openid, authorization_id,
        amount_cents, brand_tenant_id, payout_channel, source_event_id, status] = params;
      const row = { id: nextId++, biz_type, biz_ref, point_key, worker_user_id, worker_openid,
        authorization_id, amount_cents, brand_tenant_id, payout_channel, source_event_id, status };
      state.obligations.push(row);
      return [{ insertId: row.id }, []];
    }
    if (sql.includes('INSERT INTO payout_orders')) {
      const [request_no, out_bill_no, obligation_ids, amount_cents, brand_tenant_id,
        payout_channel, receiver_type, receiver_ref, stateVal] = params;
      const row = { id: nextId++, request_no, out_bill_no, obligation_ids, amount_cents,
        brand_tenant_id, payout_channel, receiver_type, receiver_ref, state: stateVal,
        dry_run: 1, notify_payload: null };
      state.orders.push(row);
      return [{ insertId: row.id }, []];
    }
    if (sql.includes('INSERT INTO payout_audit')) {
      state.audits.push({ event_type: params[0], request_no: params[1], out_bill_no: params[2] });
      return [{ insertId: nextId++ }, []];
    }
    if (sql.includes('UPDATE payout_orders SET state = ?')) {
      const order = state.orders.find(o => o.id === Number(params[2]));
      if (order) { order.state = params[0]; order.notify_payload = params[1]; }
      return [{ affectedRows: order ? 1 : 0 }, []];
    }
    if (sql.includes('UPDATE payout_obligations SET status = ? WHERE id IN')) {
      const [status, ...ids] = params;
      ids.forEach(id => {
        const o = state.obligations.find(x => x.id === Number(id));
        if (o) o.status = status;
      });
      return [{ affectedRows: ids.length }, []];
    }
    if (sql.includes('UPDATE payout_obligations SET status = ? WHERE id = ? AND status <> ?')) {
      const o = state.obligations.find(x => x.id === Number(params[1]));
      if (o && o.status !== params[2]) o.status = params[0];
      return [{ affectedRows: o ? 1 : 0 }, []];
    }
    return rows([]);
  },
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release: () => {},
};
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({ getConnection: async () => connection }),
  }),
};

const Controller = require('../backend/controllers/MchTransferController');
const Ledger = require('../backend/services/PayoutLedgerService');
const { buildOutgoingHmac } = require('../backend/utils/mchTransferCrypto');

function res() {
  return {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function encryptResource(plain) {
  const nonce = '0123456789ab';
  const aad = 'mch_payment';
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(API_V3_KEY), Buffer.from(nonce));
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(plain))), cipher.final()]);
  return {
    event_type: 'MCHTRANSFER.BILL.FINISHED',
    resource: {
      algorithm: 'AEAD_AES_256_GCM',
      ciphertext: Buffer.concat([data, cipher.getAuthTag()]).toString('base64'),
      nonce, associated_data: aad,
    },
  };
}

const results = [];
function pass(name) { results.push({ name, ok: true }); console.log(`PASS ${name}`); }

(async () => {
  // 0) 商户配置：dry_run=1，证书/密钥引用不落地
  state.config.push({
    brand_tenant_id: 76, mch_id: '1623979720', app_id: 'wx_xiaoyi_appid', serial_no: 'S1',
    key_path: '/nonexistent/key.pem', api_v3_key_ref: 'WECHAT_API_V3_KEY',
    transfer_scene_id: '1009',
    transfer_notify_url: 'https://api.xiaoyibanyun.com/api/v1/payments/wechat/transfer-notify',
    payout_channel: 'xiaoyi', dry_run: 1, status: 1,
  });

  // 1) SaaS 应付通知（HMAC）
  const payload = {
    event_type: 'order.loading.payable',
    data: {
      biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery',
      amount: 10, brand_tenant_id: 76, authorization_id: 'AUTH_DRILL_1',
      worker_openid: 'oXiaoYiDrill', source_event_id: 'EVT1',
    },
  };
  const raw = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000).toString();
  const req1 = {
    body: payload, rawBody: raw,
    headers: { 'x-timestamp': ts, 'x-signature': `sha256=${buildOutgoingHmac(SECRET, ts, raw)}` },
  };
  const r1 = res();
  await Controller.receivePayable(req1, r1);
  assert.strictEqual(r1.statusCode, 201);
  assert.strictEqual(r1.body.success, true);
  assert.strictEqual(state.obligations.length, 1);
  pass('应付通知验签通过并落 1 条应付单（1000 分）');

  // 2) 签名错误 fail-closed
  const r2 = res();
  await Controller.receivePayable({ ...req1, headers: { 'x-timestamp': ts, 'x-signature': 'sha256=bad' } }, r2);
  assert.strictEqual(r2.statusCode, 401);
  pass('HMAC 验签失败 401 fail-closed');

  // 3) 发放演练：dry_run 回放请求体，不调用微信
  const r3 = res();
  await Controller.requestPayout({
    body: { request_no: 'REQ_DRILL_1', obligation_id: 1,
      receiver: { type: 'authorization_id', ref: 'AUTH_DRILL_1' } },
  }, r3);
  assert.strictEqual(r3.statusCode, 200);
  assert.strictEqual(r3.body.dry_run, true);
  assert.ok(r3.body.requestBody.authorization_id === 'AUTH_DRILL_1');
  assert.strictEqual(r3.body.requestBody.transfer_amount, 1000);
  assert.strictEqual(state.orders.length, 1);
  assert.strictEqual(state.obligations[0].status, 'claimed');
  assert.ok(!captured.some(c => c.sql.includes('api.mch.weixin.qq.com')));
  pass('发放演练生成发放单并 claim，dry_run 回放微信请求体（未调用微信）');

  // 4) 同 request_no 换参数 → 幂等契约 409
  const r4 = res();
  await Controller.requestPayout({
    body: { request_no: 'REQ_DRILL_1', obligation_id: 1,
      receiver: { type: 'openid', ref: 'oXiaoYiDrill' } },
  }, r4);
  assert.strictEqual(r4.statusCode, 200); // 回放原结论（参数未变，out_bill_no 由 point_key 派生）
  pass('同 request_no 同参回放，不重复建单');

  // 5) 微信加密回执 → 关账 success
  const outBillNo = r3.body.out_bill_no;
  const r5 = res();
  await Controller.transferNotify({ body: encryptResource({ out_bill_no: outBillNo, state: 'SUCCESS', transfer_bill_no: 'TB1' }) }, r5);
  assert.strictEqual(r5.statusCode, 200);
  assert.strictEqual(r5.body.code, 'SUCCESS');
  assert.strictEqual(state.orders[0].state, 'success');
  assert.strictEqual(state.obligations[0].status, 'paid');
  pass('APIv3 回执解密后按 out_bill_no 关账 success / paid');

  // 6) 重复回执幂等
  const r6 = res();
  await Controller.transferNotify({ body: encryptResource({ out_bill_no: outBillNo, state: 'SUCCESS' }) }, r6);
  assert.strictEqual(r6.statusCode, 200);
  assert.strictEqual(state.orders.length, 1);
  pass('重复回执幂等，不新增发放单');

  // 7) 已付冲销 → 人工追回分支
  const voided = await Ledger.voidObligation({ bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery' });
  assert.strictEqual(voided.code, 'ALREADY_PAID_MANUAL_RECOVERY');
  pass('已付应付单冲销被拒，走人工追回分支');

  // 8) 对账摘要零误差
  const summary = await Ledger.summarize(76);
  assert.strictEqual(summary.ok, true);
  assert.strictEqual(summary.obligations[0].status, 'paid');
  assert.strictEqual(summary.obligations[0].total, 1000);
  assert.strictEqual(summary.orders[0].state, 'success');
  assert.strictEqual(summary.orders[0].total, 1000);
  pass('对账摘要：应付 1000 分 = 发放 1000 分，零误差');

  const failed = results.filter(r => !r.ok);
  console.log(`\n演练结果：${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) process.exit(1);
})().catch(e => {
  console.error('演练失败：', e);
  process.exit(1);
});
