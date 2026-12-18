/**
 * test/payout-withdrawal-trigger.test.js —— 20:3x 用户拍板 A 方案（方案 1）判据
 *
 * 口径：记账不发 + 提现另触发；入口在小蚁侧；执行层按 brand_tenant_id 分片。
 * 四条新判据：
 *   ① identity 后 payout_orders 0 条且 payable 点存在（不再自动入队）；
 *   ② 一次提现产生 N 笔逐点发放且品牌分片正确；
 *   ③ 重复提现不重复出金（认领键稳定 + AUTO-<out_bill_no> 幂等）；
 *   ④ 金额不接受用户输入且无浮点误差（只由 SUM(amount_cents) 整数分派生）。
 * 另加：脏值 fail-closed、补偿脚本 --worker 硬闸门、对账 ⑥ 语义。
 *
 * 运行：node --test test/payout-withdrawal-trigger.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const tenantPath = require.resolve('../backend/middleware/tenant');
const ledgerPath = require.resolve('../backend/services/PayoutLedgerService');
const transferPath = require.resolve('../backend/services/MchTransferService');
const queuePath = require.resolve('../backend/services/PayoutDispatchQueue');
const authPath = require.resolve('../backend/services/MchTransferAuthorizationService');

const claimAudits = [];
const enqueued = [];
let payableRows = [];
let enqueueMode = 'normal';
const connection = {
  execute: async (sql, params) => {
    if (sql.includes('INSERT INTO payout_audit')) {
      claimAudits.push({ event_type: params[0], request_no: params[1],
        point_keys: params[3], detail: params[4] });
      return [{ insertId: claimAudits.length }, []];
    }
    if (sql.includes('SELECT request_no FROM payout_audit')) {
      return [claimAudits.filter(a => a.event_type === 'payout.withdrawal.claim')
        .map(a => ({ request_no: a.request_no })), []];
    }
    if (sql.includes('FROM payout_obligations') && sql.includes('ORDER BY id ASC LIMIT ')) {
      return [payableRows, []];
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
  listPayableByWorker: async () => payableRows,
  createPayoutOrder: async () => ({ ok: true, state: 'created' }),
  recordTransferIssued: async () => ({ ok: true, changed: 1 }),
};
require.cache[ledgerPath] = {
  id: ledgerPath, filename: ledgerPath, loaded: true, exports: stubLedger,
};
require.cache[transferPath] = {
  id: transferPath, filename: transferPath, loaded: true,
  exports: {
    resolveOutBillNo: () => 'XYPAYTEST',
    loadConfig: async () => ({ dry_run: 1, payout_channel: 'xiaoyi' }),
    executeTransfer: async () => ({ ok: true, dry_run: true }),
  },
};
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: { findBrandByAuthorizationId: async () => 76, findActiveByWorker: async () => null },
};
require.cache[queuePath] = {
  id: queuePath, filename: queuePath, loaded: true,
  exports: {
    enqueue: p => {
      enqueued.push(p);
      if (enqueueMode === 'duplicate') {
        return { queued: true, duplicate: true, request_no: `AUTO-${p.pointKey}` };
      }
      return { queued: true, duplicate: false, request_no: `AUTO-${p.pointKey}` };
    },
    drain: async () => ({}),
  },
};

const S = require('../backend/services/PayoutIssuanceService');

function reset(rows) {
  claimAudits.length = 0;
  enqueued.length = 0;
  enqueueMode = 'normal';
  payableRows = rows === undefined ? [
    { id: 1, biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery',
      amount_cents: 1000, brand_tenant_id: 76, payout_channel: 'xiaoyi',
      worker_user_id: 2, authorization_id: 'AUTH_76', worker_openid: 'oW', status: 'payable' },
    { id: 2, biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:3:delivery',
      amount_cents: 2000, brand_tenant_id: 76, payout_channel: 'xiaoyi',
      worker_user_id: 2, authorization_id: 'AUTH_76', worker_openid: 'oW', status: 'payable' },
    { id: 3, biz_type: 'loading_fee', biz_ref: '880001', point_key: '880001:1:delivery',
      amount_cents: 500, brand_tenant_id: 88, payout_channel: 'xiaoyi',
      worker_user_id: 2, authorization_id: 'AUTH_88', worker_openid: 'oW', status: 'payable' },
  ] : rows;
}

const ctrlSrc = fs.readFileSync(path.join(ROOT, 'backend/controllers/MchTransferController.js'), 'utf8');
const financeSrc = fs.readFileSync(path.join(ROOT, 'backend/controllers/FinanceController.js'), 'utf8');
const retrySrc = fs.readFileSync(path.join(ROOT, 'scripts/retry-payout-auto.js'), 'utf8');
const reconcileSrc = fs.readFileSync(path.join(ROOT, 'scripts/reconcile-mch-payouts.js'), 'utf8');

test('① identity 只记账不发：控制器不再入队，响应声明需提现触发', () => {
  assert.ok(!ctrlSrc.includes('PayoutDispatchQueue.enqueue'), 'identity 分支不得自动入队');
  assert.ok(ctrlSrc.includes("code: 'WITHDRAWAL_TRIGGER_REQUIRED'"), '响应须明确提现触发');
  assert.ok(ctrlSrc.includes('getObligationByPoint'), '品牌须按 point_key 反查账本');
  assert.ok(!ctrlSrc.includes('resolveBrandTenantId()'), '不得再用环境单值品牌');
  assert.ok(reconcileSrc.includes('unclaimed_payable'), '对账须区分正常挂账与已认领未发放');
});

test('② 一次提现：N 笔逐点发放，按 brand_tenant_id 分片，金额整数分派生', async () => {
  reset();
  const r = await S.requestWorkerWithdrawal({ workerUserId: 2 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.total_cents, 3500, '1000+2000+500 整数分相加，无浮点');
  assert.strictEqual(r.points, 3);
  assert.strictEqual(r.queued, 3, '一次提现 = 3 笔逐点转账');
  assert.strictEqual(enqueued.length, 3);
  assert.strictEqual(claimAudits.length, 3, '每点一条提现认领留痕');
  assert.deepStrictEqual(r.brands, [
    { brand_tenant_id: 76, points: 2, amount_cents: 3000 },
    { brand_tenant_id: 88, points: 1, amount_cents: 500 },
  ]);
  assert.ok(r.results.every(x => x.queued), '每笔各自入队，由 loadConfig 选自己的商户号');
  assert.ok(claimAudits.every(a => a.event_type === 'payout.withdrawal.claim'));
  assert.ok(claimAudits.every(a => !a.detail.includes('oW')), '审计 detail 不落 openid 等 PII');
});

test('③ 重复提现不重复出金：认领键稳定 + 队列 duplicate 回放', async () => {
  reset();
  const a = S.resolveClaimNo(2, '990075:2:delivery');
  const b = S.resolveClaimNo(2, '990075:2:delivery');
  assert.strictEqual(a, b, '认领键稳定哈希');
  assert.ok(a.startsWith('WDR-') && a.length === 20, '固定长度、无 PII');
  assert.notStrictEqual(S.resolveClaimNo(2, '990075:3:delivery'), a, '不同点不同键');
  assert.notStrictEqual(S.resolveClaimNo(3, '990075:2:delivery'), a, '不同工人不同键');

  await S.requestWorkerWithdrawal({ workerUserId: 2 });
  enqueueMode = 'duplicate';
  const r2 = await S.requestWorkerWithdrawal({ workerUserId: 2 });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.queued, 0);
  assert.strictEqual(r2.duplicates, 3, '重复提现只回放入队回执，不重复出金');
  assert.strictEqual(r2.total_cents, 3500, '账本派生金额不变');
});

test('④ 金额不接受用户输入：HTTP 层 AMOUNT_INPUT_FORBIDDEN，且不碰账本', async () => {
  reset();
  assert.ok(financeSrc.includes("code: 'AMOUNT_INPUT_FORBIDDEN'"));
  assert.ok(financeSrc.includes('requestWorkerWithdrawal'));
  const FinanceController = require('../backend/controllers/FinanceController');
  const res = {
    code: null, body: null,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  await FinanceController.requestWithdrawal(
    { user: { userId: 2 }, body: { amount: 99999, account_info: 'x' } }, res);
  assert.strictEqual(res.code, 400);
  assert.strictEqual(res.body.code, 'AMOUNT_INPUT_FORBIDDEN');
  assert.strictEqual(enqueued.length, 0, '非法入参不得触发任何发放');
  assert.strictEqual(claimAudits.length, 0);
});

test('④b 账本脏值 fail-closed：非整数分 / 非正金额拒绝派生', async () => {
  reset([{ id: 9, biz_type: 'loading_fee', biz_ref: '1', point_key: '1:1:delivery',
    amount_cents: 10.5, brand_tenant_id: 76 }]);
  const r = await S.requestWorkerWithdrawal({ workerUserId: 2 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'INVALID_LEDGER_AMOUNT');
  assert.strictEqual(enqueued.length, 0);
});

test('⑤ 补偿与对账：--worker 硬闸门，未认领 payable 不算异常', async () => {
  assert.ok(retrySrc.includes("opt('--worker', null)"));
  assert.ok(retrySrc.includes('params.workerUserId = worker'));
  assert.ok(reconcileSrc.includes('resolveClaimNo'));
  assert.ok(reconcileSrc.includes('claimed_pending'));
  reset();
  const noWorker = await S.issuePending({ brandTenantId: 76 });
  assert.strictEqual(noWorker.code, 'WORKER_REQUIRED');
  assert.strictEqual(enqueued.length, 0, '补偿脚本不得扫全库自动发放');
});

test('⑥ 空账本：提现返回 empty，不写认领、不入队', async () => {
  reset([]);
  const r = await S.requestWorkerWithdrawal({ workerUserId: 2 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.empty, true);
  assert.strictEqual(r.total_cents, 0);
  assert.strictEqual(claimAudits.length, 0);
  assert.strictEqual(enqueued.length, 0);
});
