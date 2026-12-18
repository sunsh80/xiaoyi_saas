/**
 * test/mch-transfer-auto-payout.test.js —— X3a identity 解锁后自动发放判据
 *
 * 口径（用户 2026-12-17 19:11 拍板 A）：该点干完活 identity 更新成功即自动给钱，
 * 逐点独立；重复通知按 AUTO-<out_bill_no> 回放，不重复出金；失败留痕可补偿。
 *
 * 覆盖：账本派生收款人、fail-closed 闸门、幂等回放、失败审计、异常不抛、
 *       真实分支凭证落库、issuePending 补偿扫描。
 * 运行：node --test test/mch-transfer-auto-payout.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const tenantPath = require.resolve('../backend/middleware/tenant');
const ledgerPath = require.resolve('../backend/services/PayoutLedgerService');
const transferPath = require.resolve('../backend/services/MchTransferService');
const authPath = require.resolve('../backend/services/MchTransferAuthorizationService');

const OUT_BILL_NO = 'XYPAYTEST0000001';
const auditRows = [];
const autoOrders = [];
const claimRows = [];
let pendingRows = [];
const calls = { create: [], execute: [], receipt: [] };

const connection = {
  execute: async (sql, params) => {
    if (sql.includes('INSERT INTO payout_audit')) {
      auditRows.push({ event_type: params[0], request_no: params[1], out_bill_no: params[2] });
      return [{ insertId: 1 }, []];
    }
    if (sql.includes('SELECT out_bill_no, state, dry_run FROM payout_orders')) {
      return [autoOrders.filter(o => o.request_no === params[0]), []];
    }
    if (sql.includes('SELECT request_no FROM payout_audit')) {
      return [claimRows, []];
    }
    if (sql.includes('FROM payout_obligations') && sql.includes('ORDER BY id ASC LIMIT ')) {
      return [pendingRows, []];
    }
    return [[], []];
  },
  release: () => {},
};
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({ getConnection: async () => connection }),
  }),
};

const stubLedger = {
  STATUS: { PAYABLE: 'payable', CLAIMED: 'claimed', PAID: 'paid', VOID: 'void' },
  CHANNEL_XIAOYI: 'xiaoyi',
  getObligationByPoint: async () => null,
  listPayableByWorker: async () => [],
  createPayoutOrder: async () => ({ ok: true, state: 'created' }),
  recordTransferIssued: async () => ({ ok: true, changed: 1 }),
};
const stubTransfer = {
  resolveOutBillNo: () => OUT_BILL_NO,
  loadConfig: async () => ({ dry_run: 1, payout_channel: 'xiaoyi' }),
  executeTransfer: async () => ({ ok: true, dry_run: true }),
};
// ⑪ A：闸门按 authorization_id 反查品牌。夹具固定为 76，与 obligation 默认品牌一致。
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: { findBrandByAuthorizationId: async () => 76, findActiveByWorker: async () => null },
};
require.cache[ledgerPath] = {
  id: ledgerPath, filename: ledgerPath, loaded: true, exports: stubLedger,
};
require.cache[transferPath] = {
  id: transferPath, filename: transferPath, loaded: true, exports: stubTransfer,
};

const S = require('../backend/services/PayoutIssuanceService');

const BIZ = { bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery' };
function obligation(overrides = {}) {
  return {
    id: 1, biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery',
    amount_cents: 1000, brand_tenant_id: 76, payout_channel: 'xiaoyi',
    authorization_id: 'AUTH_1', worker_openid: 'oWorker1', status: 'payable',
    ...overrides,
  };
}
function reset(overrides = {}) {
  auditRows.length = 0;
  autoOrders.length = 0;
  claimRows.length = 0;
  pendingRows = [];
  calls.create.length = 0;
  calls.execute.length = 0;
  calls.receipt.length = 0;
  stubLedger.getObligationByPoint = async () => (overrides.obligation === undefined ? obligation() : overrides.obligation);
  stubLedger.createPayoutOrder = async p => { calls.create.push(p); return overrides.created || { ok: true, state: 'created' }; };
  stubLedger.recordTransferIssued = async p => { calls.receipt.push(p); return { ok: true, changed: 1 }; };
  stubTransfer.resolveOutBillNo = overrides.outBillNo === null
    ? () => null : () => (overrides.outBillNo || OUT_BILL_NO);
  stubTransfer.loadConfig = async () => overrides.config === undefined
    ? { dry_run: 1, payout_channel: 'xiaoyi' } : overrides.config;
  stubTransfer.executeTransfer = async p => { calls.execute.push(p); return overrides.transfer || { ok: true, dry_run: true }; };
}

test('收款人只从账本已绑身份派生：授权单优先、openid 降级、无身份拒发', () => {
  assert.deepStrictEqual(S.resolveReceiver(obligation()), { type: 'authorization_id', ref: 'AUTH_1' });
  assert.deepStrictEqual(S.resolveReceiver(obligation({ authorization_id: null })), { type: 'openid', ref: 'oWorker1' });
  assert.strictEqual(S.resolveReceiver(obligation({ authorization_id: null, worker_openid: null })), null);
  assert.strictEqual(S.resolveReceiver(null), null);
  assert.strictEqual(S.resolveRequestNo(OUT_BILL_NO), `AUTO-${OUT_BILL_NO}`);
});

test('identity 解锁后自动发放：账本派生收款人 + AUTO 幂等键 + dry_run 回放 + 审计', async () => {
  reset();
  const r = await S.issueByObligation({ ...BIZ, trigger: 'identity' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.duplicate, false);
  assert.strictEqual(r.out_bill_no, OUT_BILL_NO);
  assert.strictEqual(r.request_no, `AUTO-${OUT_BILL_NO}`);
  assert.strictEqual(r.dry_run, true);
  assert.strictEqual(calls.create.length, 1);
  assert.deepStrictEqual(calls.create[0].receiver, { type: 'authorization_id', ref: 'AUTH_1' });
  assert.strictEqual(calls.create[0].requestNo, `AUTO-${OUT_BILL_NO}`);
  assert.strictEqual(calls.create[0].dryRun, true);
  assert.strictEqual(calls.execute.length, 1);
  assert.ok(auditRows.some(a => a.event_type === 'payout.auto'));
});

test('无 authorization_id 时走 openid 降级路径', async () => {
  reset({ obligation: obligation({ authorization_id: null }) });
  const r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(calls.create[0].receiver, { type: 'openid', ref: 'oWorker1' });
});

test('fail-closed：未绑身份 / 通道非 xiaoyi / 账本脏值，均不调用微信', async () => {
  reset({ obligation: obligation({ authorization_id: null, worker_openid: null }) });
  let r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'IDENTITY_NOT_BOUND');
  assert.strictEqual(calls.execute.length, 0);

  reset({ obligation: obligation({ payout_channel: 'saas_legacy' }) });
  r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'CHANNEL_NOT_ENABLED');
  assert.strictEqual(calls.execute.length, 0);

  reset({ obligation: obligation({ amount_cents: 0 }) });
  r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'INVALID_LEDGER_PARAMS');
  assert.strictEqual(calls.execute.length, 0);

  reset({ obligation: null });
  r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'OBLIGATION_NOT_FOUND');

  reset({ outBillNo: null });
  r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'OUT_BILL_NO_UNAVAILABLE');
});

test('重复 identity：obligation 已 claimed 且有 AUTO 单 → duplicate 回放，不再建单/出钱', async () => {
  reset({
    obligation: obligation({ status: 'claimed' }),
  });
  autoOrders.push({ request_no: `AUTO-${OUT_BILL_NO}`, out_bill_no: OUT_BILL_NO, state: 'created', dry_run: 1 });
  const r = await S.issueByObligation({ ...BIZ, trigger: 'identity' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.duplicate, true);
  assert.strictEqual(r.state, 'created');
  assert.strictEqual(calls.create.length, 0);
  assert.strictEqual(calls.execute.length, 0);
});

test('createPayoutOrder duplicate 时不调用微信（严格不重复出金）', async () => {
  reset({ created: { ok: true, duplicate: true, state: 'created', dry_run: true } });
  const r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.duplicate, true);
  assert.strictEqual(calls.execute.length, 0);
});

test('异常状态：已 claimed 但无 AUTO 单 → OBLIGATION_NOT_PAYABLE，交人工/对账', async () => {
  reset({ obligation: obligation({ status: 'claimed' }) });
  const r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'OBLIGATION_NOT_PAYABLE');
  assert.strictEqual(r.ledger_status, 'claimed');
  assert.strictEqual(calls.execute.length, 0);
});

test('失败兜底：建单失败 / 微信失败均写 payout.auto.failed 且不换号', async () => {
  reset({ created: { ok: false, code: 'IDEMPOTENCY_PARAM_MISMATCH', status: 409 } });
  let r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'IDEMPOTENCY_PARAM_MISMATCH');
  assert.ok(auditRows.some(a => a.event_type === 'payout.auto.failed'));

  reset({ transfer: { ok: false, code: 'SYSTEM_ERROR', status: 502 } });
  r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'SYSTEM_ERROR');
  assert.strictEqual(r.out_bill_no, OUT_BILL_NO, 'SYSTEM_ERROR 用原号重试，禁止换号');
  assert.ok(auditRows.some(a => a.event_type === 'payout.auto.failed'));
});

test('配置读取失败保持 dry_run；真实分支落 transfer_bill_no / package_info 凭证', async () => {
  reset({ config: null });
  assert.strictEqual(await S.resolveDryRun(76), true);
  reset({ config: { dry_run: 0 } });
  assert.strictEqual(await S.resolveDryRun(76), true, '缺 XIAOYI_PAYOUT_REAL 仍 dry_run');

  reset({
    config: { dry_run: 0, payout_channel: 'xiaoyi' },
    transfer: { ok: true, dry_run: false, transfer_bill_no: 'TB1', package_info: 'PKG1', state: 'WAIT_USER_CONFIRM' },
  });
  process.env.XIAOYI_PAYOUT_REAL = 'true';
  try {
    const r = await S.issueByObligation(BIZ);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.dry_run, false);
    assert.strictEqual(calls.receipt.length, 1);
    assert.strictEqual(calls.receipt[0].transferBillNo, 'TB1');
    assert.strictEqual(calls.receipt[0].packageInfo, 'PKG1');
    assert.strictEqual(calls.create[0].dryRun, false);
  } finally {
    delete process.env.XIAOYI_PAYOUT_REAL;
  }
});

test('服务内部异常不抛，返回 AUTO_ISSUE_EXCEPTION 并留痕', async () => {
  reset();
  stubLedger.getObligationByPoint = async () => { throw new Error('db down'); };
  const r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.code, 'AUTO_ISSUE_EXCEPTION');
  assert.ok(auditRows.some(a => a.event_type === 'payout.auto.failed'));
});

test('issuePending 必填 worker：无工人 ID 不扫全库（方案 1 硬闸门）', async () => {
  reset();
  pendingRows = [{ biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery' }];
  const r = await S.issuePending({ brandTenantId: 76, limit: 10 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'WORKER_REQUIRED');
  assert.strictEqual(calls.create.length, 0, '不得绕过提现触发自动发放');
});

test('issuePending 补偿扫描：只补已提现认领的点，逐点独立发放', async () => {
  reset();
  pendingRows = [
    { biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery' },
    { biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:3:delivery' },
  ];
  claimRows.push({ request_no: S.resolveClaimNo(2, '990075:2:delivery') },
    { request_no: S.resolveClaimNo(2, '990075:3:delivery') });
  const r = await S.issuePending({ brandTenantId: 76, workerUserId: 2, limit: 10 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.scanned, 2);
  assert.strictEqual(r.unclaimed, 0);
  assert.strictEqual(r.issued, 2);
  assert.strictEqual(r.failed, 0);
  assert.strictEqual(calls.create.length, 2, '每个点各发一次，逐点独立');
});

test('未认领的 payable 是正常挂账，补偿扫描不发放', async () => {
  reset();
  pendingRows = [
    { biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery' },
    { biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:3:delivery' },
  ];
  claimRows.push({ request_no: S.resolveClaimNo(2, '990075:2:delivery') });
  const r = await S.issuePending({ workerUserId: 2, limit: 10 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.scanned, 1);
  assert.strictEqual(r.unclaimed, 1);
  assert.strictEqual(calls.create.length, 1);
});

test('⑪ A：授权单号品牌与 obligation 不一致 → RECEIVER_BRAND_MISMATCH，不调用微信', async () => {
  reset();
  require.cache[authPath].exports.findBrandByAuthorizationId = async () => 999;
  try {
    const r = await S.issueByObligation(BIZ);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'RECEIVER_BRAND_MISMATCH');
    assert.strictEqual(calls.execute.length, 0);
    assert.ok(auditRows.some(a => a.event_type === 'payout.auto.failed'));
  } finally {
    require.cache[authPath].exports.findBrandByAuthorizationId = async () => 76;
  }
});

test('配置按品牌无行 → BRAND_CONFIG_MISSING fail-closed + 告警', async () => {
  reset({ config: null });
  const r = await S.issueByObligation(BIZ);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'BRAND_CONFIG_MISSING');
  assert.strictEqual(calls.execute.length, 0);
  assert.ok(auditRows.some(a => a.event_type === 'payout.auto.failed'));
});
