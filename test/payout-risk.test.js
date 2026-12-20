/**
 * test/payout-risk.test.js
 * T5.1/T5.2 风控视图与阈值停派：平台维度汇总、失败标记三处、停派、解封阻断。
 * 独立文件：require 服务前 stub 依赖（getTenantConnection 的内存 SQL 路由器）。
 * 运行：node --test test/payout-risk.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');

const DAY = 86400000;
const NOW = Date.parse('2026-12-20T10:00:00+08:00');

// 内存数据（用例间可改）
const state = {
  platforms: [
    { code: 'partner_a', status: 1, credit_limit_cents: 10000, overdue_days: 7, rescue_after_days: 15 },
    { code: 'partner_b', status: 1, credit_limit_cents: 10000, overdue_days: 7, rescue_after_days: 15 },
  ],
  obligations: [],
  orders: [],
  payoutOrders: [],
  audits: [],
  claims: [],
  updates: [],
  auditWrites: [],
};

function reset() {
  state.platforms = [
    { code: 'partner_a', status: 1, credit_limit_cents: 10000, overdue_days: 7, rescue_after_days: 15 },
    { code: 'partner_b', status: 1, credit_limit_cents: 10000, overdue_days: 7, rescue_after_days: 15 },
  ];
  state.obligations = [];
  state.orders = [];
  state.payoutOrders = [];
  state.audits = [];
  state.claims = [];
  state.updates = [];
  state.auditWrites = [];
}

/** 造一条 payable（biz_ref = order_no 才是可归属的口径） */
function addPayable(code, orderNo, amountCents, daysAgo) {
  state.obligations.push({
    id: state.obligations.length + 1,
    point_key: `${orderNo}-order-order`,
    amount_cents: amountCents,
    biz_ref: orderNo,
    status: 'payable',
    payout_channel: 'xiaoyi',
    created_at: new Date(NOW - daysAgo * DAY),
  });
  state.orders.push({ id: state.orders.length + 1, order_no: orderNo, payer_platform_code: code });
}

function rows(sql, params) {
  const p = params || [];
  if (/FROM third_party_platforms WHERE status IN/.test(sql)) {
    return state.platforms.filter(x => x.status === 1 || x.status === 2)
      .map(x => ({ ...x, code: x.code }));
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
      if (ob.created_at < grouped[k].oldest_at) grouped[k].oldest_at = ob.created_at;
    }
    return Object.values(grouped);
  }
  if (/LEFT JOIN orders ord ON ord\.order_no = ob\.biz_ref/.test(sql) && /COUNT\(\*\) AS payable_count/.test(sql)) {
    const orphans = state.obligations.filter(ob =>
      ['payable', 'claimed'].includes(ob.status) &&
      !state.orders.some(o => o.order_no === ob.biz_ref && o.payer_platform_code));
    return [{ payable_count: orphans.length, exposure_cents: orphans.reduce((s, o) => s + o.amount_cents, 0) }];
  }
  if (/FROM payout_audit\s*WHERE event_type = \?\s*ORDER BY id DESC LIMIT 1/.test(sql)) {
    const hit = state.audits.filter(a => a.event_type === p[0]).slice(-1)[0];
    return hit ? [{ detail: hit.detail }] : [];
  }
  if (/MAX\(created_at\) AS latest_at FROM payout_audit/.test(sql)) {
    const hits = state.audits.filter(a => a.event_type === p[0]);
    return [{ n: hits.length, latest_at: hits.length ? new Date(NOW) : null }];
  }
  if (/COALESCE\(SUM\(amount_cents\), 0\) AS total\s*FROM payout_orders WHERE state/.test(sql)) {
    const hits = state.payoutOrders.filter(o => o.state === p[0]);
    return [{ n: hits.length, total: hits.reduce((s, o) => s + o.amount_cents, 0) }];
  }
  if (/FROM payout_audit\s*WHERE event_type = \? AND detail LIKE/.test(sql)) {
    return [{ n: state.audits.filter(a => a.event_type === p[0] && String(a.detail).includes('next=failed')).length }];
  }
  if (/JOIN third_party_platforms tp ON tp\.owner_tenant_id = po\.brand_tenant_id/.test(sql)) {
    // 平台级失败/审计/回退聚合：按品牌反查；本夹具用 brand=平台名映射
    return [];
  }
  if (/COUNT\(\*\) AS n, COALESCE\(SUM\(amount_cents\), 0\) AS total\s*FROM rescue_claims/.test(sql)) {
    const hits = state.claims.filter(c => c.status === p[0]);
    const grouped = {};
    for (const c of hits) {
      grouped[c.platform_code] = grouped[c.platform_code] || { platform_code: c.platform_code, n: 0, total: 0 };
      grouped[c.platform_code].n++;
      grouped[c.platform_code].total += c.amount_cents;
    }
    return Object.values(grouped);
  }
  if (/FROM rescue_claims ORDER BY id DESC LIMIT/.test(sql)) {
    return state.claims.slice().reverse().map(c => ({ ...c }));
  }
  if (/SELECT code, status, credit_limit_cents FROM third_party_platforms WHERE code = \?/.test(sql)) {
    const x = state.platforms.find(v => v.code === p[0]);
    return x ? [{ code: x.code, status: x.status, credit_limit_cents: x.credit_limit_cents }] : [];
  }
  if (/SELECT COUNT\(\*\) AS n FROM rescue_claims\s*WHERE platform_code = \? AND status = \?/.test(sql)) {
    return [{ n: state.claims.filter(c => c.platform_code === p[0] && c.status === p[1]).length }];
  }
  if (/UPDATE third_party_platforms SET status = \?/.test(sql)) {
    const cfg = state.platforms.find(v => v.code === p[1] && v.status === p[2]);
    const affected = cfg ? (cfg.status = p[0], 1) : 0;
    state.updates.push({ sql, params: p });
    return [{ affectedRows: affected }];
  }
  if (/INSERT INTO payout_audit/.test(sql)) {
    state.auditWrites.push({ sql, params: p });
    return [{ insertId: state.auditWrites.length }];
  }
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
          // mysql2: 读操作返回 [行数组, fields]；写操作返回 [ResultSetHeader 对象, fields]
          if (/^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql)) return [r[0] || {}, []];
          return [r, []];
        },
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
      }),
    }),
  }),
};

const Risk = require('../backend/services/PayoutRiskService');

test('T5.1: 风险视图按平台汇总敞口，不按品牌分别算', async () => {
  reset();
  // A 名下两个品牌各 99 元，按品牌算都不触发；按平台汇总 198 元必须超 100 元限额
  addPayable('partner_a', 'XY-A1', 9900, 10);
  addPayable('partner_a', 'XY-A2', 9900, 10);
  addPayable('partner_b', 'XY-B1', 1000, 10);
  const r = await Risk.getRiskView();
  assert.equal(r.ok, true);
  const a = r.platforms.find(p => p.platform_code === 'partner_a');
  const b = r.platforms.find(p => p.platform_code === 'partner_b');
  assert.equal(a.exposure_cents, 19800);
  assert.equal(a.payable_count, 2);
  assert.equal(a.over_limit, true);
  assert.equal(b.exposure_cents, 1000);
  assert.equal(b.over_limit, false);
  assert.equal(a.oldest_age_days, 10);
});

test('T5.1: 失败标记三处都能在视图看到', async () => {
  reset();
  state.audits.push({ event_type: 'payout.auto.failed', detail: 'code=WECHAT_API_ERROR' });
  state.audits.push({ event_type: 'order.close', detail: 'state=FAILED, next=failed' });
  state.payoutOrders.push({ state: 'failed', amount_cents: 3000, brand_tenant_id: 42, out_bill_no: 'OB1' });
  const r = await Risk.getRiskView();
  assert.equal(r.failure_markers.audit_failed.count, 1);
  assert.equal(r.failure_markers.audit_failed.latest_code, 'code=WECHAT_API_ERROR');
  assert.equal(r.failure_markers.failed_orders.count, 1);
  assert.equal(r.failure_markers.failed_orders.total_cents, 3000);
  assert.equal(r.failure_markers.fallback_payable.count, 1);
  // 无 out_bill_no 的审计只进全局 failure_markers，差额必须单列可见（不丢事实）
  assert.equal(r.unattributed_failure_markers.audit_failed, 1);
  assert.equal(r.unattributed_failure_markers.fallback_payable, 1);
  assert.match(r.unattributed_failure_markers.description, /out_bill_no/);
});

test('T5.1: 无失败标记时未归属差额为 0，不制造假告警', async () => {
  reset();
  const r = await Risk.getRiskView();
  assert.equal(r.unattributed_failure_markers.audit_failed, 0);
  assert.equal(r.unattributed_failure_markers.fallback_payable, 0);
});

test('T5.1: 无法归属的存量应付单列 unattributed，不计入平台敞口', async () => {
  reset();
  addPayable('partner_a', 'XY-A1', 5000, 10);
  state.obligations.push({
    id: 99, biz_ref: 'SAAS-LEGACY-1', point_key: 'legacy', amount_cents: 8000,
    status: 'payable', payout_channel: 'xiaoyi', created_at: new Date(NOW - 3 * DAY),
  });
  const r = await Risk.getRiskView();
  assert.equal(r.unattributed.payable_count, 1);
  assert.equal(r.unattributed.exposure_cents, 8000);
  assert.equal(r.platforms.find(p => p.platform_code === 'partner_a').exposure_cents, 5000);
});

test('T5.2: 敞口 ≥ 额度且账龄超阈值 → SUSPENDED，未达阈值的平台不受影响', async () => {
  reset();
  addPayable('partner_a', 'XY-A1', 10000, 10);
  addPayable('partner_b', 'XY-B1', 9900, 10);
  const r = await Risk.scanAndSuspend(NOW);
  assert.equal(r.ok, true);
  assert.deepEqual(r.suspended, ['partner_a']);
  assert.deepEqual(r.unchanged, ['partner_b']);
  assert.equal(state.platforms.find(p => p.code === 'partner_a').status, 2);
  assert.equal(state.platforms.find(p => p.code === 'partner_b').status, 1);
  assert.ok(state.auditWrites.some(w => String(w.params[0]) === 'payout.risk.suspend'));
});

test('T5.2: 账龄未超 overdue_days 不误冻（正常结算窗口）', async () => {
  reset();
  addPayable('partner_a', 'XY-A1', 20000, 2);
  const r = await Risk.scanAndSuspend(NOW);
  assert.deepEqual(r.suspended, []);
  assert.equal(state.platforms[0].status, 1);
});

test('T5.2: 敞口未清零拒绝解封', async () => {
  reset();
  state.platforms[0].status = 2;
  addPayable('partner_a', 'XY-A1', 10000, 10);
  const r = await Risk.unsuspend('partner_a');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'EXPOSURE_NOT_CLEARED');
  assert.equal(state.platforms[0].status, 2);
});

test('T5.2: 存在 open 追偿即使敞口清零也不解封', async () => {
  reset();
  state.platforms[0].status = 2;
  state.claims.push({ id: 1, platform_code: 'partner_a', amount_cents: 5000, status: 'open' });
  const r = await Risk.unsuspend('partner_a');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'OPEN_RESCUE_CLAIMS');
});

test('T5.2: 敞口清零 + 无 open 追偿 + 管理员调用 → 解封', async () => {
  reset();
  state.platforms[0].status = 2;
  state.claims.push({ id: 1, platform_code: 'partner_a', amount_cents: 5000, status: 'recovered' });
  const r = await Risk.unsuspend('partner_a');
  assert.equal(r.ok, true);
  assert.equal(state.platforms[0].status, 1);
  assert.ok(state.auditWrites.some(w => String(w.params[0]) === 'payout.risk.unsuspend'));
});

test('T5.2: 冻结只挡新派单，不阻断回款/关账（服务层无自动解封）', async () => {
  reset();
  state.platforms[0].status = 2;
  addPayable('partner_a', 'XY-A1', 10000, 10);
  const scan = await Risk.scanAndSuspend(NOW);
  assert.deepEqual(scan.suspended, []); // 已冻结不重复处理
  assert.equal(state.platforms[0].status, 2); // 扫描器不会自动解封
  const view = await Risk.getRiskView('partner_a');
  assert.equal(view.platforms[0].status, 2);
  assert.equal(view.platforms[0].exposure_cents, 10000); // 冻结平台仍在视图里可见
});

