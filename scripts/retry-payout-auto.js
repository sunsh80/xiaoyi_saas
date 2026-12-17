#!/usr/bin/env node
/**
 * X3a 自动发放补偿入口（运维/对账手动触发，非 HTTP 端点）
 *
 * 背景：identity 更新解锁后服务端自动发放；若当时建单/微信调用失败，
 * 只写 payout.auto.failed 审计、不阻断 HMAC 通知（避免重试风暴）。
 * 本脚本扫描「已绑身份仍 payable」的点，逐点重放自动发放，靠
 * AUTO-<out_bill_no> 幂等保证不重复出金。
 *
 * 用法：
 *   node scripts/retry-payout-auto.js                 # 全品牌，最多 50 条
 *   node scripts/retry-payout-auto.js --brand 76     # 只看某品牌租户
 *   node scripts/retry-payout-auto.js --limit 10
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
const params = { limit: Number.isFinite(limit) && limit > 0 ? limit : 50 };
if (brand !== null) params.brandTenantId = Number(brand);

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
