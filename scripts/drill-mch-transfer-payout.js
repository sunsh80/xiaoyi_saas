#!/usr/bin/env node
/**
 * 演练：小蚁侧商家转账 X1 + X2b 全链路（不碰真钱、不连真实 MySQL / 微信）
 *
 * X2b 口径（用户 17:34 拍板）：下单即通知挂应付（无身份）→ 该点完成回传后
 *   推一次 identity 更新解锁发放 → 逐点独立、干完就给钱；两点之间无必然联系。
 *
 * 链路：SaaS 应付通知(HMAC，无身份) → identity 更新(HMAC，立即 ACK 入异步队列)
 *      → 队列串行消费自动发放(dry_run 回放) → 发放演练 → WAIT_USER_CONFIRM 不退回 payable
 *      → SUCCESS 关账 → 重复回执幂等 → 已付冲销人工追回 / 第二个点未干活不发钱
 *      → 重复 identity 幂等 / 对账摘要零误差。
 * X3b：identity 响应只给 payout.queued 入队回执；断言发放产物前须 await Queue.drain()。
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
    // X2b identity 动态 SET（只补不改）：形如 SET worker_openid = ?, authorization_id = ? WHERE id = ?
    if (sql.includes('UPDATE payout_obligations SET') && sql.includes('WHERE id = ?')
        && !sql.includes('status = ?')) {
      const setPart = sql.split('SET ')[1].split(' WHERE id = ?')[0];
      const cols = setPart.split(',').map(s => s.trim().split(' = ')[0].trim());
      const id = Number(params[params.length - 1]);
      const o = state.obligations.find(x => x.id === id);
      if (o) cols.forEach((col, i) => { o[col] = params[i]; });
      return [{ affectedRows: o ? 1 : 0 }, []];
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
const Queue = require('../backend/services/PayoutDispatchQueue');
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

function signedReq(payload) {
  const raw = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000).toString();
  return {
    body: payload, rawBody: raw,
    headers: { 'x-timestamp': ts, 'x-signature': `sha256=${buildOutgoingHmac(SECRET, ts, raw)}` },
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

  // 1) 下单即通知：无身份挂应付（逐点独立，一条一点）
  const payable = {
    event_type: 'order.loading.payable',
    data: {
      biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery',
      amount: 10, brand_tenant_id: 76, payout_channel: 'xiaoyi',
    },
  };
  const r1 = res();
  await Controller.receivePayable(signedReq(payable), r1);
  assert.strictEqual(r1.statusCode, 201);
  assert.strictEqual(r1.body.success, true);
  assert.strictEqual(state.obligations.length, 1);
  assert.strictEqual(state.obligations[0].authorization_id, null);
  assert.strictEqual(state.obligations[0].worker_openid, null);
  pass('下单即通知：逐点挂 1 条应付单（1000 分），无工人身份');

  // 2) 该点完成回传后的 identity 更新（同一 point_key，只补身份）
  const identity = {
    event_type: 'order.loading.payable.identity',
    data: {
      biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery',
      worker_openid: 'oXiaoYiDrill', authorization_id: 'AUTH_DRILL_1',
      source_event_id: 'EVT1',
    },
  };
  const r2 = res();
  await Controller.receivePayable(signedReq(identity), r2);
  assert.strictEqual(r2.statusCode, 200);
  assert.strictEqual(r2.body.success, true);
  assert.strictEqual(state.obligations[0].authorization_id, 'AUTH_DRILL_1');
  assert.strictEqual(state.obligations[0].worker_openid, 'oXiaoYiDrill');
  assert.strictEqual(state.obligations.length, 1, 'identity 更新不得新建应付单');
  assert.ok(state.audits.some(a => a.event_type === 'obligation.identity'));
  pass('该点完成回传推 identity 更新：只补身份、不新建应付、留审计');

  // 2b) X3b：identity 立即 ACK 并入队（HTTP 200 只表投递确认，不表出金完成）
  assert.strictEqual(r2.body.payout.queued, true);
  assert.strictEqual(r2.body.payout.duplicate, false);
  assert.match(r2.body.payout.request_no, /^AUTO-XYPAY[0-9A-F]{16}$/);
  assert.strictEqual(r2.body.payout.ok, undefined, 'ACK 不得携带发放结果');
  assert.strictEqual(r2.body.payout.dry_run, undefined, 'ACK 不得等待微信/发放返回');
  assert.strictEqual(state.orders.length, 0, '入队阶段不得已经建发放单');
  pass('X3b 立即 ACK：payout.queued 回执，不 await 发放、不携带出金结果');

  // 2c) X3a：队列串行消费后自动发放（用户 19:11 拍板 A「干完就给钱」）
  const drained = await Queue.drain();
  assert.strictEqual(drained.running, false);
  assert.strictEqual(drained.size, 0);
  assert.strictEqual(drained.last_result.ok, true);
  assert.strictEqual(drained.last_result.dry_run, true);
  assert.strictEqual(drained.last_result.duplicate, false);
  assert.strictEqual(state.orders.length, 1);
  assert.strictEqual(state.orders[0].request_no, `AUTO-${drained.last_result.out_bill_no}`);
  assert.strictEqual(state.orders[0].receiver_type, 'authorization_id');
  assert.strictEqual(state.orders[0].receiver_ref, 'AUTH_DRILL_1');
  assert.strictEqual(state.obligations[0].status, 'claimed');
  assert.ok(state.audits.some(a => a.event_type === 'payout.auto'));
  pass('队列串行消费后自动发放：AUTO-<out_bill_no> 幂等键、账本派生收款人、dry_run 回放并 claim');

  // 演练夹具隔离：精确清理自动发放产物，保留后续 X1 requestPayout 演练路径（生产不回滚）
  state.orders.length = 0;
  state.obligations[0].status = 'payable';

  // 3) 第二个点独立挂账（另一伙人，尚未干活）
  const payable2 = {
    event_type: 'order.loading.payable',
    data: {
      biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:3:delivery',
      amount: 10, brand_tenant_id: 76, payout_channel: 'xiaoyi',
    },
  };
  const rp2 = res();
  await Controller.receivePayable(signedReq(payable2), rp2);
  assert.strictEqual(rp2.statusCode, 201);
  assert.strictEqual(state.obligations.length, 2);
  const rNoWork = res();
  await Controller.requestPayout({
    body: { request_no: 'REQ_NO_WORK', obligation_id: state.obligations[1].id,
      receiver: { type: 'authorization_id', ref: 'AUTH_OTHER_CREW' } },
  }, rNoWork);
  assert.strictEqual(rNoWork.statusCode, 409);
  assert.strictEqual(rNoWork.body.code, 'IDENTITY_NOT_BOUND');
  pass('逐点独立：第二个点未干活不发钱（IDENTITY_NOT_BOUND），不影响第一个点');

  // 4) 签名错误 fail-closed
  const r4 = res();
  await Controller.receivePayable({
    ...signedReq(payable), headers: { 'x-timestamp': Math.floor(Date.now() / 1000).toString(), 'x-signature': 'sha256=bad' },
  }, r4);
  assert.strictEqual(r4.statusCode, 401);
  pass('HMAC 验签失败 401 fail-closed');

  // 5) 发放演练：dry_run 回放请求体，不调用微信
  const r5 = res();
  await Controller.requestPayout({
    body: { request_no: 'REQ_DRILL_1', obligation_id: 1,
      receiver: { type: 'authorization_id', ref: 'AUTH_DRILL_1' } },
  }, r5);
  assert.strictEqual(r5.statusCode, 200);
  assert.strictEqual(r5.body.dry_run, true);
  assert.ok(r5.body.requestBody.authorization_id === 'AUTH_DRILL_1');
  assert.strictEqual(r5.body.requestBody.transfer_amount, 1000);
  assert.strictEqual(state.orders.length, 1);
  assert.strictEqual(state.obligations[0].status, 'claimed');
  assert.ok(!captured.some(c => c.sql.includes('api.mch.weixin.qq.com')));
  pass('发放演练生成发放单并 claim，dry_run 回放微信请求体（未调用微信）');

  // 6) 同 request_no 换参数 → 幂等回放（不出第二笔）
  const r6 = res();
  await Controller.requestPayout({
    body: { request_no: 'REQ_DRILL_1', obligation_id: 1,
      receiver: { type: 'openid', ref: 'oXiaoYiDrill' } },
  }, r6);
  assert.strictEqual(r6.statusCode, 200);
  assert.strictEqual(state.orders.length, 1);
  pass('同 request_no 同参回放，不重复建单');

  // 7) WAIT_USER_CONFIRM：保持 claimed，绝不退回 payable（防重复出金）
  const outBillNo = r5.body.out_bill_no;
  const r7 = res();
  await Controller.transferNotify({ body: encryptResource({ out_bill_no: outBillNo, state: 'WAIT_USER_CONFIRM' }) }, r7);
  assert.strictEqual(r7.statusCode, 200);
  assert.strictEqual(state.orders[0].state, 'processing');
  assert.strictEqual(state.obligations[0].status, 'claimed');
  pass('WAIT_USER_CONFIRM 回执：processing + claimed，不退回 payable');

  // 8) SUCCESS 关账
  const r8 = res();
  await Controller.transferNotify({ body: encryptResource({ out_bill_no: outBillNo, state: 'SUCCESS', transfer_bill_no: 'TB1' }) }, r8);
  assert.strictEqual(r8.statusCode, 200);
  assert.strictEqual(r8.body.code, 'SUCCESS');
  assert.strictEqual(state.orders[0].state, 'success');
  assert.strictEqual(state.obligations[0].status, 'paid');
  pass('APIv3 回执解密后按 out_bill_no 关账 success / paid');

  // 9) 重复回执幂等
  const r9 = res();
  await Controller.transferNotify({ body: encryptResource({ out_bill_no: outBillNo, state: 'SUCCESS' }) }, r9);
  assert.strictEqual(r9.statusCode, 200);
  assert.strictEqual(state.orders.length, 1);
  pass('重复回执幂等，不新增发放单');

  // 10) 已付冲销 → 人工追回分支
  const voided = await Ledger.voidObligation({ bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery' });
  assert.strictEqual(voided.code, 'ALREADY_PAID_MANUAL_RECOVERY');
  pass('已付应付单冲销被拒，走人工追回分支');

  // 11) 对账摘要零误差
  const summary = await Ledger.summarize(76);
  assert.strictEqual(summary.ok, true);
  const paidGroup = summary.obligations.find(o => o.status === 'paid');
  const payableGroup = summary.obligations.find(o => o.status === 'payable');
  assert.strictEqual(paidGroup.total, 1000);
  assert.strictEqual(payableGroup.total, 1000, '第二个点未干活仍挂应付，独立留账');
  assert.strictEqual(summary.orders[0].state, 'success');
  assert.strictEqual(summary.orders[0].total, 1000);
  pass('对账摘要：已付 1000 分 = 发放 1000 分；未干活点独立挂账 1000 分');

  // 12) X3a 自动发放幂等：第三个点干完 → 自动发放 → 重复 identity 通知只回放不重复出钱
  const payable3 = {
    event_type: 'order.loading.payable',
    data: {
      biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:9:delivery',
      amount: 10, brand_tenant_id: 76, payout_channel: 'xiaoyi',
    },
  };
  const rp3 = res();
  await Controller.receivePayable(signedReq(payable3), rp3);
  assert.strictEqual(rp3.statusCode, 201);
  const identity3 = {
    event_type: 'order.loading.payable.identity',
    data: {
      biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:9:delivery',
      worker_openid: 'oXiaoYiCrew9', source_event_id: 'EVT9',
    },
  };
  const ri3 = res();
  await Controller.receivePayable(signedReq(identity3), ri3);
  assert.strictEqual(ri3.statusCode, 200);
  assert.strictEqual(ri3.body.payout.queued, true);
  assert.strictEqual(ri3.body.payout.duplicate, false);
  await Queue.drain();
  assert.strictEqual(Queue.stats().last_result.ok, true);
  const ordersAfterFirst = state.orders.length;
  const rid3 = res();
  await Controller.receivePayable(signedReq(identity3), rid3);
  assert.strictEqual(rid3.statusCode, 200);
  assert.strictEqual(rid3.body.payout.queued, true);
  await Queue.drain();
  assert.strictEqual(Queue.stats().last_result.duplicate, true, '重复 identity 必须回放');
  assert.strictEqual(state.orders.length, ordersAfterFirst, '不得重复建单/出钱');
  pass('自动发放幂等：重复 identity 入队后 duplicate 回放，不重复建单/出钱');

  const failed = results.filter(r => !r.ok);
  console.log(`\n演练结果：${results.length - failed.length}/${results.length} PASS`);
  if (failed.length) process.exit(1);
})().catch(e => {
  console.error('演练失败：', e);
  process.exit(1);
});
