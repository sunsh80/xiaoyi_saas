/**
 * test/mch-transfer-x2b.test.js —— X2b 逐点独立 / 身份绑定 / 四态状态机判据
 *
 * 口径（用户 17:34 拍板）：下单即通知挂应付（无身份）→ 该点完成回传后按点推 identity
 * 更新解锁发放 → 逐点独立、干完就给钱；两个点之间没有必然联系。
 *
 * 覆盖：bindObligationIdentity 只补不改、发钱前身份闸门、receiver 与账本身份一致、
 *       四态回执（WAIT_USER_CONFIRM 不得退回 payable）、真实分支凭证落库。
 * 运行：node --test test/mch-transfer-x2b.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const tenantPath = require.resolve('../backend/middleware/tenant');
let activeConnection = null;
let handlers = [];
const captured = [];
const baseConnection = () => ({
  execute: async (sql, params) => {
    captured.push({ sql, params });
    for (const h of handlers) {
      if (h.match.test(sql)) return h.fn(sql, params);
    }
    return [[], []];
  },
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release: () => {},
});
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({ getConnection: async () => activeConnection }),
  }),
};

const Ledger = require('../backend/services/PayoutLedgerService');

function reset(handlersArg = []) {
  handlers = handlersArg;
  captured.length = 0;
  activeConnection = baseConnection();
}

const POINT = '990075:2:delivery';
function row(overrides = {}) {
  return {
    id: 1, biz_ref: '990075', point_key: POINT, status: 'payable',
    worker_user_id: null, worker_openid: null, authorization_id: null, source_event_id: null,
    amount_cents: 1000, brand_tenant_id: 76, payout_channel: 'xiaoyi',
    ...overrides,
  };
}

test('bindObligationIdentity：从空补齐身份、只补不改、已付锁定', async () => {
  let r = row();
  const updates = [];
  reset([
    { match: /FROM payout_obligations WHERE biz_type = \? AND biz_ref = \? AND point_key = \? LIMIT 1/, fn: () => [[r], []] },
    { match: /UPDATE payout_obligations SET worker_user_id|UPDATE payout_obligations SET worker_openid|UPDATE payout_obligations SET authorization_id|UPDATE payout_obligations SET source_event_id/, fn: (_s, p) => { updates.push(p); return [{ affectedRows: 1 }, []]; } },
  ]);
  const bound = await Ledger.bindObligationIdentity({
    bizType: 'loading_fee', bizRef: '990075', pointKey: POINT,
    workerOpenid: 'oXiaoYiPoint2', sourceEventId: 'EVT_POINT2',
  });
  assert.strictEqual(bound.ok, true);
  assert.strictEqual(bound.changed, true);
  assert.ok(updates.length === 1);
  assert.ok(captured.some(c => c.sql.includes('INSERT INTO payout_audit') && c.params[0] === 'obligation.identity'));

  // 同参再推：duplicate（changed=false），不重复写 audit
  r = row({ worker_openid: 'oXiaoYiPoint2', source_event_id: 'EVT_POINT2' });
  const dup = await Ledger.bindObligationIdentity({
    bizType: 'loading_fee', bizRef: '990075', pointKey: POINT, workerOpenid: 'oXiaoYiPoint2',
  });
  assert.strictEqual(dup.ok, true);
  assert.strictEqual(dup.changed, false);

  // 换一伙人：身份冲突，禁止改派
  const conflict = await Ledger.bindObligationIdentity({
    bizType: 'loading_fee', bizRef: '990075', pointKey: POINT, workerOpenid: 'oAnotherCrew',
  });
  assert.strictEqual(conflict.code, 'IDENTITY_CONFLICT');
  assert.strictEqual(conflict.status, 409);

  // 已付/已冲销：身份锁定
  r = row({ status: 'paid' });
  assert.strictEqual((await Ledger.bindObligationIdentity({
    bizType: 'loading_fee', bizRef: '990075', pointKey: POINT, workerOpenid: 'oNew',
  })).code, 'IDENTITY_LOCKED');

  // 缺参 / 点不存在
  assert.strictEqual((await Ledger.bindObligationIdentity({})).code, 'INVALID_PARAMS');
});

test('recordObligation 同键带身份回放时补齐 identityBound（下单无身份 → 完成后补）', async () => {
  const r = row();
  reset([
    { match: /FROM payout_obligations WHERE biz_type = \? AND biz_ref = \? AND point_key = \? LIMIT 1/, fn: () => [[r], []] },
    { match: /UPDATE payout_obligations SET/, fn: () => [{ affectedRows: 1 }, []] },
  ]);
  const params = {
    bizType: 'loading_fee', bizRef: '990075', pointKey: POINT,
    amountCents: 1000, brandTenantId: 76, workerOpenid: 'oXiaoYiPoint2',
  };
  const dup = await Ledger.recordObligation(params);
  assert.strictEqual(dup.duplicate, true);
  assert.strictEqual(dup.identityBound, true);
  assert.ok(captured.some(c => c.sql.includes('worker_openid = ?')));
});

test('createPayoutOrder：没干活不发钱（身份闸门）+ receiver 必须等于账本身份', async () => {
  let r = row(); // 无身份
  reset([
    { match: /FROM payout_orders WHERE request_no = \? LIMIT 1/, fn: () => [[], []] },
    { match: /FROM payout_obligations WHERE id IN/, fn: () => [[r], []] },
    { match: /INSERT INTO payout_orders/, fn: () => [{ insertId: 9 }, []] },
    { match: /UPDATE payout_obligations SET status = \? WHERE id IN/, fn: () => [{ affectedRows: 1 }, []] },
  ]);
  const base = {
    requestNo: 'REQ_X2B', outBillNo: 'XYPAY_X2B', obligationIds: [1],
    amountCents: 1000, brandTenantId: 76,
    receiver: { type: 'authorization_id', ref: 'AUTH_X2B' },
  };
  assert.strictEqual((await Ledger.createPayoutOrder(base)).code, 'IDENTITY_NOT_BOUND');

  r = row({ authorization_id: 'AUTH_X2B' });
  const mismatch = await Ledger.createPayoutOrder({ ...base, receiver: { type: 'authorization_id', ref: 'AUTH_OTHER_CREW' } });
  assert.strictEqual(mismatch.code, 'RECEIVER_IDENTITY_MISMATCH');

  const ok = await Ledger.createPayoutOrder(base);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.dry_run, true);

  const real = await Ledger.createPayoutOrder({ ...base, requestNo: 'REQ_X2B_REAL', dryRun: false });
  assert.strictEqual(real.dry_run, false);
  const insert = captured.find(c => c.sql.includes('INSERT INTO payout_orders') && c.params[0] === 'REQ_X2B_REAL');
  assert.ok(insert);
  assert.strictEqual(insert.params[insert.params.length - 1], 0);
});

test('closeByNotify 四态：WAIT_USER_CONFIRM 保持 claimed 不退回 payable', async () => {
  const order = { id: 9, obligation_ids: '[1]', amount_cents: 1000, state: 'created', dry_run: 0 };
  reset([
    { match: /FROM payout_orders\s+WHERE out_bill_no = \? LIMIT 1 FOR UPDATE/, fn: () => [[order], []] },
    { match: /UPDATE payout_orders SET state = \?/, fn: () => [{ affectedRows: 1 }, []] },
    { match: /UPDATE payout_obligations SET status = \? WHERE id IN/, fn: () => [{ affectedRows: 1 }, []] },
  ]);
  const waiting = await Ledger.closeByNotify({ out_bill_no: 'XYPAY_X2B', state: 'WAIT_USER_CONFIRM' });
  assert.strictEqual(waiting.state, 'processing');
  assert.strictEqual(waiting.pending, true);
  assert.ok(!captured.some(c => c.sql.includes('UPDATE payout_obligations SET status = ? WHERE id IN')),
    'WAIT_USER_CONFIRM 不得把 obligation 退回 payable（防重复出金）');

  captured.length = 0;
  const cancelled = await Ledger.closeByNotify({ out_bill_no: 'XYPAY_X2B', state: 'CANCELLED' });
  assert.strictEqual(cancelled.state, 'failed');
  assert.strictEqual(cancelled.pending, false);
  assert.ok(captured.some(c => c.sql.includes('UPDATE payout_obligations SET status = ? WHERE id IN')));

  captured.length = 0;
  const success = await Ledger.closeByNotify({ out_bill_no: 'XYPAY_X2B', state: 'SUCCESS' });
  assert.strictEqual(success.state, 'success');
  assert.strictEqual(success.pending, false);
});

test('recordTransferIssued 落 transfer_bill_no / package_info / wx_state 凭证', async () => {
  reset([{ match: /UPDATE payout_orders SET transfer_bill_no/, fn: () => [{ affectedRows: 1 }, []] }]);
  const r = await Ledger.recordTransferIssued({
    outBillNo: 'XYPAY_X2B', transferBillNo: 'TB_X2B', packageInfo: 'PKG_X2B',
    state: 'WAIT_USER_CONFIRM', wxState: 'WAIT_USER_CONFIRM',
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.changed, 1);
  assert.ok(captured.some(c => c.sql.includes('dry_run = 0')));
  assert.ok(captured.some(c => c.sql.includes('INSERT INTO payout_audit') && c.params[0] === 'order.issued'));
  assert.strictEqual((await Ledger.recordTransferIssued({})).code, 'INVALID_PARAMS');
});
