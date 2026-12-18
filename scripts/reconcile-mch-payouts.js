#!/usr/bin/env node
/**
 * 对账：小蚁侧通用发放账本（只读，五段 join，零误差判据）
 *
 * 运行：
 *   node scripts/reconcile-mch-payouts.js             # 真实库（生产/本地）
 *   node scripts/reconcile-mch-payouts.js --stub      # 内存夹具自测（无 DB 也可验脚本逻辑）
 *   node scripts/reconcile-mch-payouts.js --brand 76  # 只看某品牌租户
 *   node scripts/reconcile-mch-payouts.js --export-point-keys=/tmp/xiaoyi-keys.json
 *        # 资金链审查 §4 ⑤：导出本侧 payout_obligations 的 point_key 汇总，
 *        # 交 SaaS 侧 reconcile-loading-fee-payouts.js --cross-check=<path> 做跨侧比对（不跨库连）。
 *
 * 判据（全部只读，不改任何数据）：
 *   ① 应付单各状态计数/金额；② 发放单各状态计数/金额；
 *   ③ 已付应付金额 = success 发放单金额（按 brand_tenant_id）；
 *   ④ claimed 应付 vs 在途发放单（created/processing）数量提示；
 *   ⑤ 审计流水完整性（order.create / order.close 成对）；
 *   ⑥ 方案 1：已认领（payout.withdrawal.claim）且已绑身份仍 payable 的点应为 0；
 *      未认领的 payable 是「记账不发」的正常挂账，只作观测、不算异常。
 */
'use strict';

const fs = require('fs');
const { resolveClaimNo, AUDIT_CLAIM } = require('../backend/services/PayoutIssuanceService');
const STUB = process.argv.includes('--stub');
const brandIdx = process.argv.indexOf('--brand');
const BRAND = brandIdx >= 0 ? Number(process.argv[brandIdx + 1]) : null;
const exportHit = process.argv.find(a => a.startsWith('--export-point-keys='));
const EXPORT_KEYS = exportHit ? exportHit.slice('--export-point-keys='.length) : null;

let pool;
if (STUB) {
  const rows = [
    { status: 'paid', n: 1, total: 1000, brand_tenant_id: 76 },
  ];
  const orders = [
    { state: 'success', dry_run: 1, n: 1, total: 1000, brand_tenant_id: 76 },
  ];
  const audits = [
    { event_type: 'order.create', n: 1 }, { event_type: 'order.close', n: 1 },
  ];
  pool = {
    getConnection: async () => ({
      execute: async sql => {
        if (sql.includes('GROUP BY status')) return [rows, []];
        if (sql.includes('GROUP BY state, dry_run')) return [orders, []];
        if (sql.includes('GROUP BY event_type')) return [audits, []];
        if (sql.includes('COUNT(*) AS n') && sql.includes("status = 'payable'")) return [[{ n: 0 }], []];
        if (sql.includes('obligation_ids')) return [{ n: 0 }, []];
        return [[], []];
      },
      release: () => {},
    }),
  };
} else {
  pool = require('../backend/middleware/tenant').getTenantConnection('global');
}

const brandClause = BRAND === null ? '' : ' AND brand_tenant_id = ?';
const args = BRAND === null ? [] : [BRAND];

(async () => {
  const connection = await pool.getConnection();
  const checks = [];
  let obligationRows = [];
  try {
    const [obligations] = await connection.execute(
      `SELECT status, brand_tenant_id, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total
       FROM payout_obligations WHERE 1 = 1${brandClause} GROUP BY status, brand_tenant_id`, args);
    const [orders] = await connection.execute(
      `SELECT state, dry_run, brand_tenant_id, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total
       FROM payout_orders WHERE 1 = 1${brandClause} GROUP BY state, dry_run, brand_tenant_id`, args);
    const [auditGroups] = await connection.execute(
      `SELECT event_type, COUNT(*) AS n FROM payout_audit GROUP BY event_type`, []);
    const [notifyAudits] = await connection.execute(
      `SELECT event_type, point_keys FROM payout_audit
       WHERE event_type IN ('order.close', 'order.paid-notify', 'order.paid-notify-fail')`, []);
    const audits = auditGroups;
    const [pending] = await connection.execute(
      `SELECT point_key, worker_user_id FROM payout_obligations
       WHERE status = 'payable' AND payout_channel = 'xiaoyi'${brandClause}
         AND ((authorization_id IS NOT NULL AND authorization_id <> '')
              OR (worker_openid IS NOT NULL AND worker_openid <> ''))`, args);
    const [claimRows] = await connection.execute(
      `SELECT request_no FROM payout_audit WHERE event_type = ?`, [AUDIT_CLAIM]);
    const claimSet = new Set((claimRows || []).map(r => String(r.request_no)));
    // ⑤ 跨侧 point_key 汇总导出（只读；不改 7 条判据数量）。
    const [obKeys] = await connection.execute(
      `SELECT point_key, biz_ref, amount_cents, brand_tenant_id, payout_channel, status
         FROM payout_obligations WHERE 1 = 1${brandClause} ORDER BY point_key`, args);
    obligationRows = obKeys || [];

    const paid = obligations.filter(r => r.status === 'paid');
    const success = orders.filter(r => r.state === 'success');
    const paidTotal = paid.reduce((s, r) => s + Number(r.total), 0);
    const successTotal = success.reduce((s, r) => s + Number(r.total), 0);
    checks.push({
      name: '① 应付单分组', ok: true,
      detail: obligations.map(r => `${r.status}:${r.n}/${r.total}分`).join(' ') || '(空)',
    });
    checks.push({
      name: '② 发放单分组', ok: true,
      detail: orders.map(r => `${r.state}(dry=${r.dry_run}):${r.n}/${r.total}分`).join(' ') || '(空)',
    });
    checks.push({
      name: '③ 已付应付 = success 发放单', ok: paidTotal === successTotal,
      detail: `${paidTotal} 分 vs ${successTotal} 分`,
    });
    const claimed = obligations.filter(r => r.status === 'claimed').reduce((s, r) => s + Number(r.n), 0);
    const inflight = orders.filter(r => ['created', 'processing'].includes(r.state)).reduce((s, r) => s + Number(r.n), 0);
    checks.push({
      name: '④ claimed 与在途发放单数量一致', ok: claimed === inflight,
      detail: `claimed=${claimed}, inflight=${inflight}`,
    });
    const created = (audits.find(a => a.event_type === 'order.create') || { n: 0 }).n;
    const closed = (audits.find(a => a.event_type === 'order.close') || { n: 0 }).n;
    checks.push({
      name: '⑤ 审计流水成对（create/close）', ok: closed <= created,
      detail: `create=${created}, close=${closed}`,
    });
    const claimedPending = (pending || []).filter(r => claimSet.has(
      resolveClaimNo(r.worker_user_id, r.point_key)
    )).length;
    const unclaimedPayable = (pending || []).length - claimedPending;
    checks.push({
      name: '⑥ 已提现认领且已绑身份未发放（应为 0，非 0 走 --worker 补发）',
      ok: claimedPending === 0,
      detail: `claimed_pending=${claimedPending}, unclaimed_payable=${unclaimedPayable}（记账不发，正常挂账）`,
    });
    // ⑦ ③ 已付事实出站：每条带点键的 success 关账都必须有成功出站留痕，
    // 否则 SaaS xiaoyi_payable_legs 永远停在 payable（P0-2 跨侧账实不符）。
    const parseKeys = raw => {
      try { return JSON.parse(raw || '[]'); } catch { return []; }
    };
    const closesWithKeys = notifyAudits.filter(
      a => a.event_type === 'order.close' && parseKeys(a.point_keys).length > 0
    ).length;
    const notified = notifyAudits.filter(a => a.event_type === 'order.paid-notify').length;
    const notifyFails = notifyAudits.filter(a => a.event_type === 'order.paid-notify-fail').length;
    checks.push({
      name: '⑦ 已付关账均有成功出站回写留痕',
      ok: closesWithKeys === notified,
      detail: `close=${closesWithKeys}, notified=${notified}, failed=${notifyFails}`,
    });
  } finally {
    connection.release();
  }

  if (EXPORT_KEYS) {
    try {
      fs.writeFileSync(EXPORT_KEYS, JSON.stringify({
        source: 'xiaoyi',
        generated_at: new Date().toISOString(),
        obligations: obligationRows,
      }, null, 2));
      console.log(`EXPORT point_key 汇总（${obligationRows.length} 应付单）→ ${EXPORT_KEYS}`);
    } catch (e) {
      checks.push({ name: '导出 point_key 汇总', ok: false, detail: e.message });
    }
  }

  for (const c of checks) {
    console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name} — ${c.detail}`);
  }
  const failed = checks.filter(c => !c.ok);
  console.log(`\n对账结果：${checks.length - failed.length}/${checks.length} 零误差`);
  // CLI 运行后必须显式结束 mysql2 连接池，否则空闲连接保活导致进程不退出
  // （生产首次真实库对账曾挂起 8m+，ssh 会话卡在 tail 缓冲）。
  if (!STUB && typeof pool.end === 'function') await pool.end();
  if (failed.length) process.exit(1);
})().catch(e => {
  console.error('对账失败：', e.message);
  process.exit(1);
});
