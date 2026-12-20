/**
 * test/payout-rescue.test.js
 * T5.5 救济③可兜底：人工审批判据、代付关账、追偿 open→recovered、解封阻断。
 * 对抗式：只有满足判据才能审批；未 recovered 不解封；违约方不能自助解封。
 * 运行：node --test test/payout-rescue.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

const DAY = 86400000;
const NOW = Date.parse('2026-12-20T10:00:00+08:00');
const state = {
  platforms: [], obligations: [], orders: [], claims: [], audits: [], updates: [], nextClaimId: 1,
};

function reset() {
  state.platforms = [{ code: 'partner_a', status: 2, credit_limit_cents: 10000, overdue_days: 7, rescue_after_days: 15 }];
  state.obligations = [{
    id: 5, point_key: 'XY-A1-order-order', amount_cents: 3000, biz_ref: 'XY-A1',
    status: 'payable', payout_channel: 'xiaoyi', created_at: new Date(NOW - 20 * DAY),
  }];
  state.orders = [{ id: 11, order_no: 'XY-A1', payer_platform_code: 'partner_a' }];
  state.claims = [];
  state.audits = [];
  state.updates = [];
  state.nextClaimId = 1;
}

function rows(sql, params) {
  const p = params || [];
  if (/SELECT code, status, rescue_after_days FROM third_party_platforms/.test(sql)) {
    const x = state.platforms.find(v => v.code === p[0]);
    return x ? [{ code: x.code, status: x.status, rescue_after_days: x.rescue_after_days }] : [];
  }
  if (/FROM payout_obligations ob\s*LEFT JOIN orders ord/.test(sql)) {
    const ob = state.obligations.find(o => o.id === p[0]);
    if (!ob) return [];
    const ord = state.orders.find(o => o.order_no === ob.biz_ref);
    return [{ ...ob, payer_platform_code: ord ? ord.payer_platform_code : null }];
  }
  if (/SELECT COUNT\(\*\) AS n FROM rescue_claims\s*WHERE obligation_id = \? AND status = \?/.test(sql)) {
    return [{ n: state.claims.filter(c => c.obligation_id === p[0] && c.status === p[1]).length }];
  }
  if (/UPDATE payout_obligations SET payout_channel = \?/.test(sql)) {
    const ob = state.obligations.find(o => o.id === p[1] && o.payout_channel === p[2] && ['payable', 'claimed'].includes(o.status));
    if (ob) ob.payout_channel = p[0];
    state.updates.push({ sql, params: p });
    return [{ affectedRows: ob ? 1 : 0 }];
  }
  if (/INSERT INTO rescue_claims/.test(sql)) {
    const claim = {
      id: state.nextClaimId++, platform_code: p[0], obligation_id: p[1], point_key: p[2],
      rescue_out_bill_no: p[3], amount_cents: p[4], status: p[5], approved_by: p[6], approved_at: new Date(NOW),
    };
    state.claims.push(claim);
    return [{ insertId: claim.id }];
  }
  if (/SELECT id, platform_code, obligation_id, point_key, amount_cents, status\s*FROM rescue_claims WHERE id/.test(sql)) {
    const c = state.claims.find(x => x.id === p[0]);
    return c ? [c] : [];
  }
  if (/SELECT id, platform_code, amount_cents, status FROM rescue_claims WHERE id/.test(sql)) {
    const c = state.claims.find(x => x.id === p[0]);
    return c ? [c] : [];
  }
  if (/SELECT id, status, payout_channel FROM payout_obligations WHERE id/.test(sql)) {
    const o = state.obligations.find(x => x.id === p[0]);
    return o ? [{ id: o.id, status: o.status, payout_channel: o.payout_channel }] : [];
  }
  if (/UPDATE payout_obligations SET status = \? WHERE id/.test(sql)) {
    const ob = state.obligations.find(o => o.id === p[1] && ['payable', 'claimed'].includes(o.status));
    if (ob) ob.status = p[0];
    state.updates.push({ sql, params: p });
    return [{ affectedRows: ob ? 1 : 0 }];
  }
  if (/UPDATE rescue_claims SET status = \?/.test(sql)) {
    const c = state.claims.find(x => x.id === p[1] && x.status === p[2]);
    if (c) c.status = p[0];
    return [{ affectedRows: c ? 1 : 0 }];
  }
  if (/SELECT code, status, credit_limit_cents FROM third_party_platforms WHERE code = \?/.test(sql)) {
    const x = state.platforms.find(v => v.code === p[0]);
    return x ? [{ code: x.code, status: x.status, credit_limit_cents: x.credit_limit_cents }] : [];
  }
  if (/SELECT COUNT\(\*\) AS n FROM rescue_claims\s*WHERE platform_code = \? AND status = \?/.test(sql)) {
    return [{ n: state.claims.filter(c => c.platform_code === p[0] && c.status === p[1]).length }];
  }
  if (/UPDATE third_party_platforms SET status = \?/.test(sql)) {
    const x = state.platforms.find(v => v.code === p[1] && v.status === p[2]);
    if (x) x.status = p[0];
    return [{ affectedRows: x ? 1 : 0 }];
  }
  if (/SELECT ord\.payer_platform_code AS platform_code,\s*COUNT\(\*\)/.test(sql)) {
    const grouped = {};
    for (const ob of state.obligations) {
      if (!['payable', 'claimed'].includes(ob.status)) continue;
      const ord = state.orders.find(o => o.order_no === ob.biz_ref);
      if (!ord || !ord.payer_platform_code) continue;
      const k = ord.payer_platform_code;
      grouped[k] = grouped[k] || { platform_code: k, payable_count: 0, exposure_cents: 0, oldest_at: ob.created_at };
      grouped[k].payable_count++;
      grouped[k].exposure_cents += ob.amount_cents;
    }
    return Object.values(grouped);
  }
  if (/LEFT JOIN orders ord ON ord\.order_no = ob\.biz_ref/.test(sql) && /COUNT\(\*\) AS payable_count/.test(sql)) return [{ payable_count: 0, exposure_cents: 0 }];
  if (/INSERT INTO payout_audit/.test(sql)) { state.audits.push({ sql, params: p }); return [{ insertId: state.audits.length }]; }
  return [];
}

const tenantPath = require.resolve('../backend/middleware/tenant');
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({
      getConnection: async () => ({
        execute: async (sql, params) => {
          const r = rows(sql, params);
          if (/^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql)) return [r[0] || {}, []];
          return [r, []];
        },
        beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
      }),
    }),
  }),
};

const Risk = require('../backend/services/PayoutRiskService');
const Controller = require('../backend/controllers/AdminPayoutRiskController');

function makeReq(overrides = {}) {
  return {
    user: { userId: 900, role: 'tenant_admin' },
    params: {}, query: {}, body: {}, ...overrides,
  };
}
function makeRes() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

const baseParams = { platform_code: 'partner_a', obligation_id: 5, rescue_out_bill_no: 'RESCUE-001' };

test('T5.5: 平台未 SUSPENDED → 拒绝兜底审批', async () => {
  reset();
  state.platforms[0].status = 1;
  const r = await Risk.approveRescue(baseParams, 900, NOW);
  assert.equal(r.code, 'PLATFORM_NOT_SUSPENDED');
  assert.equal(state.claims.length, 0);
});

test('T5.5: 归属平台不符 → 拒绝（不能拿 A 的审批兜底 B 的点）', async () => {
  reset();
  state.orders[0].payer_platform_code = 'partner_b';
  const r = await Risk.approveRescue(baseParams, 900, NOW);
  assert.equal(r.code, 'OBLIGATION_PLATFORM_MISMATCH');
});

test('T5.5: 账龄未达 rescue_after_days → 拒绝', async () => {
  reset();
  state.obligations[0].created_at = new Date(NOW - 3 * DAY);
  const r = await Risk.approveRescue(baseParams, 900, NOW);
  assert.equal(r.code, 'RESCUE_NOT_DUE');
});

test('T5.5: 常规通道外（已被代付接管）→ 拒绝，防重复审批', async () => {
  reset();
  state.obligations[0].payout_channel = 'xiaoyi_rescue';
  const r = await Risk.approveRescue(baseParams, 900, NOW);
  assert.equal(r.code, 'OBLIGATION_NOT_RESCUABLE');
});

test('T5.5: 判据齐全 → 审批通过，claim=open、通道转 xiaoyi_rescue、审计留痕', async () => {
  reset();
  const r = await Risk.approveRescue(baseParams, 900, NOW);
  assert.equal(r.ok, true);
  assert.equal(r.status, 'open');
  assert.equal(r.amount_cents, 3000);
  assert.equal(state.claims.length, 1);
  assert.equal(state.claims[0].approved_by, 900);
  assert.equal(state.claims[0].rescue_out_bill_no, 'RESCUE-001');
  assert.equal(state.obligations[0].payout_channel, 'xiaoyi_rescue');
  assert.ok(state.audits.some(a => String(a.params[0]) === 'payout.rescue.approved'));
});

test('T5.5: 同一点已有 open 追偿 → 拒绝重复审批', async () => {
  reset();
  await Risk.approveRescue(baseParams, 900, NOW);
  const r = await Risk.approveRescue(baseParams, 900, NOW);
  assert.equal(r.code, 'CLAIM_ALREADY_OPEN');
  assert.equal(state.claims.length, 1);
});

test('T5.5: 代付关账 → obligation=paid，claim 仍 open', async () => {
  reset();
  const a = await Risk.approveRescue(baseParams, 900, NOW);
  const r = await Risk.confirmRescuePaid(a.claim_id);
  assert.equal(r.ok, true);
  assert.equal(state.obligations[0].status, 'paid');
  assert.equal(state.claims[0].status, 'open');
  assert.ok(state.audits.some(x => String(x.params[0]) === 'payout.rescue.paid'));
});

test('T5.5: 代付关账后未 recovered → 拒绝解封（哪怕敞口已清零）', async () => {
  reset();
  const a = await Risk.approveRescue(baseParams, 900, NOW);
  await Risk.confirmRescuePaid(a.claim_id);
  const r = await Risk.unsuspend('partner_a');
  assert.equal(r.code, 'OPEN_RESCUE_CLAIMS');
  assert.equal(state.platforms[0].status, 2);
});

test('T5.5: 追偿 recovered + 敞口清零 + 管理员调用 → 解封', async () => {
  reset();
  const a = await Risk.approveRescue(baseParams, 900, NOW);
  await Risk.confirmRescuePaid(a.claim_id);
  const rec = await Risk.confirmClaimRecovered(a.claim_id);
  assert.equal(rec.ok, true);
  assert.equal(state.claims[0].status, 'recovered');
  const r = await Risk.unsuspend('partner_a');
  assert.equal(r.ok, true);
  assert.equal(state.platforms[0].status, 1);
});

test('T5.2/T5.5: 违约方（worker）JWT 不能自助解封或审批代付', async () => {
  reset();
  const req = makeReq({ user: { userId: 7, role: 'worker' }, params: { platform_code: 'partner_a' } });
  const res = makeRes();
  await Controller.unsuspend(req, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'ADMIN_ROLE_REQUIRED');

  const req2 = makeReq({ user: { userId: 7, role: 'worker' }, body: baseParams });
  const res2 = makeRes();
  await Controller.approveRescue(req2, res2);
  assert.equal(res2.statusCode, 403);
  assert.equal(state.claims.length, 0);
});

test('T5.5: 管理员审批端点返回 201 且不回显密钥', async () => {
  reset();
  const req = makeReq({ body: baseParams });
  const res = makeRes();
  await Controller.approveRescue(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.ok(!JSON.stringify(res.body).includes('secret'));
});
