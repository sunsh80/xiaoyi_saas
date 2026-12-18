#!/usr/bin/env node
/**
 * 方案 1（20:3x 拍板）按工人补发入口（运维/对账手动触发，非 HTTP 端点）
 *
 * 背景：记账不发 + 提现另触发。identity 只绑身份、点留在 payable；
 * 工人提现时写 payout.withdrawal.claim 认领并逐点入队；若当时建单/微信调用失败，
 * 只写 payout.auto.failed 审计，本脚本按工人补发**已认领**的点，靠
 * AUTO-<out_bill_no> 幂等保证不重复出金。
 *
 * 硬约束：--worker 必填。无工人 ID 的全库扫描等于绕过提现触发，
 * issuePending 会直接返回 WORKER_REQUIRED，不发放任何点。
 *
 * 用法：
 *   node scripts/retry-payout-auto.js --worker 2          # 补发该工人已认领的点
 *   node scripts/retry-payout-auto.js --worker 2 --brand 76
 *   node scripts/retry-payout-auto.js --worker 2 --limit 10
 *
 * 注意：本脚本会写账本（发放单/审计），不是只读对账；真实出金仍由
 * wechat_mch_transfer_config.dry_run + XIAOYI_PAYOUT_REAL 双开关控制，
 * 默认 dry_run=1 只回放请求体、不碰钱。
 */
'use strict';

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const brand = opt('--brand', null);
const limit = Number(opt('--limit', 50));
const worker = Number(opt('--worker', null));
const params = { limit: Number.isFinite(limit) && limit > 0 ? limit : 50 };
if (brand !== null) params.brandTenantId = Number(brand);
if (Number.isFinite(worker) && worker > 0) params.workerUserId = worker;

const { issuePending } = require('../backend/services/PayoutIssuanceService');

(async () => {
  const r = await issuePending(params);
  if (!r.ok) {
    console.error(`补偿扫描失败：${r.code}`);
    process.exit(1);
  }
  console.log(`补偿完成：scanned=${r.scanned} issued=${r.issued} duplicate=${r.duplicate} failed=${r.failed}`);
  for (const item of r.results) {
    if (!item.ok) console.error(`  FAIL ${item.out_bill_no || '-'} ${item.code}`);
  }
  // CLI 运行后必须显式结束连接池（与 reconcile-mch-payouts.js 同款坑）
  const { getTenantConnection } = require('../backend/middleware/tenant');
  const pool = getTenantConnection('global');
  if (typeof pool.end === 'function') await pool.end();
  if (r.failed > 0) process.exit(1);
})().catch(e => {
  console.error('补偿执行异常：', e.message);
  process.exit(1);
});
