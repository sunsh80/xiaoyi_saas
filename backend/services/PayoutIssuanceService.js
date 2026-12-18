// backend/services/PayoutIssuanceService.js
/**
 * P2-6d X3a：identity 解锁后自动发放（用户 2026-12-17 19:11 拍板 A）
 *
 * 语义（20:3x 用户拍板 A 方案 = 记账不发 + 提现另触发）：
 *      下单即按点挂应付（无身份）→ 该点完成回传推 identity 更新（只绑身份、留在 payable）
 *      → 工人在小蚁侧发起一次提现 → requestWorkerWithdrawal 按 worker 聚合待发点、
 *      按账本 brand_tenant_id 分片，逐点入异步队列发起商家转账。
 *      「一次提现 = N 笔逐点转账，每笔对应自己的商户号」，不做跨商户号合并。
 *
 * 红线（与 X1/X2b 账本契约一致）：
 *   · 幂等键 request_no = AUTO-<out_bill_no>；out_bill_no 由 biz_type/biz_ref/point_key
 *     稳定哈希生成，重复 identity 通知不会换号、不会重复出钱；
 *   · 收款人只从账本已绑定身份派生（authorization_id 优先，openid 降级），
 *     禁止调用方指定；createPayoutOrder 会再校验一次 receiver.ref；
 *   · duplicate 直接回放，不再调用微信（比演练入口更保守，严格不重复出金）；
 *   · fail-closed：非 payable / 非 xiaoyi 通道 / 未绑身份 / 金额非法一律拒绝；
 *   · 任何失败返回可判定 code + 写 payout.auto.failed 审计，绝不抛到 HMAC 通知层
 *     （避免 SaaS 侧重试风暴）；补偿入口 issuePending() 由对账/运维调用；
 *   · 全程 dry_run 由 MchTransferService 双开关控制，本服务不打开真实出金；
 *   · 审计 detail 只记 code/状态，不落 openid 等 PII。
 */
'use strict';

const crypto = require('crypto');
const { getTenantConnection } = require('../middleware/tenant');
const Ledger = require('./PayoutLedgerService');
const Transfer = require('./MchTransferService');
const Authorization = require('./MchTransferAuthorizationService');
const PayoutIssuedCloser = require('./PayoutIssuedCloser');

const AUTO_PREFIX = 'AUTO-';
const CLAIM_PREFIX = 'WDR-';
const AUDIT_ISSUED = 'payout.auto';
const AUDIT_FAILED = 'payout.auto.failed';
const AUDIT_CLAIM = 'payout.withdrawal.claim';

/**
 * 提现认领键：稳定哈希、固定长度、键内不含 PII。
 * 记在 payout_audit.request_no 上，是「该点已被一次提现动作认领」的唯一事实源；
 * issuePending 与对账第 ⑥ 判据据此区分「允许挂账」与「应发未发」。
 */
function resolveClaimNo(workerUserId, pointKey) {
  const w = Number(workerUserId);
  if (!(w > 0) || !pointKey) return null;
  const digest = crypto.createHash('sha256')
    .update(`${w}:${String(pointKey)}`)
    .digest('hex').slice(0, 16).toUpperCase();
  return `${CLAIM_PREFIX}${digest}`;
}

/** 写提现认领/审计流水；detail 只记品牌与整数分，不落 openid 等 PII */
async function writeClaimAudit(pointKey, requestNo, brandTenantId, amountCents) {
  const pool = getTenantConnection('global');
  const connection = await pool.getConnection();
  try {
    await connection.execute(
      `INSERT INTO payout_audit (event_type, request_no, out_bill_no, point_keys, detail)
       VALUES (?, ?, ?, ?, ?)`,
      [AUDIT_CLAIM, requestNo, null, JSON.stringify([pointKey]),
        `brand=${Number(brandTenantId)} amount_cents=${Number(amountCents)}`]
    );
    return true;
  } catch {
    return false;
  } finally {
    connection.release();
  }
}

/** 已认领点集合：一次批量查询，避免逐点 EXISTS 与字符串模糊匹配 */
async function loadClaimedSet(workerUserId, rows) {
  const keys = rows.map(r => resolveClaimNo(workerUserId, r.point_key)).filter(Boolean);
  if (!keys.length) return new Set();
  const marks = keys.map(() => '?').join(',');
  const pool = getTenantConnection('global');
  const connection = await pool.getConnection();
  try {
    const [found] = await connection.execute(
      `SELECT request_no FROM payout_audit WHERE event_type = ? AND request_no IN (${marks})`,
      [AUDIT_CLAIM, ...keys]
    );
    return new Set((found || []).map(r => String(r.request_no)));
  } catch {
    return new Set();
  } finally {
    connection.release();
  }
}

/**
 * ⑪ A：receiver 品牌一致硬闸门。authorization_id 是商户号维度，
 * 必须用「本品牌 + 本工人」的生效授权单号，否则微信必拒且凭证链串品牌。
 */
async function assertReceiverBrand(obligation, receiver) {
  if (!receiver || receiver.type !== 'authorization_id') return null;
  let brand = null;
  try {
    brand = await Authorization.findBrandByAuthorizationId(receiver.ref);
  } catch {
    brand = null;
  }
  if (brand === null || Number(brand) !== Number(obligation.brand_tenant_id)) {
    return { ok: false, code: 'RECEIVER_BRAND_MISMATCH', status: 409 };
  }
  return null;
}

/** 收款人只能来自账本已绑定身份：免确认授权单优先，openid 为降级路径 */
function resolveReceiver(obligation) {
  if (!obligation) return null;
  if (obligation.authorization_id) {
    return { type: 'authorization_id', ref: String(obligation.authorization_id) };
  }
  if (obligation.worker_openid) {
    return { type: 'openid', ref: String(obligation.worker_openid) };
  }
  return null;
}

/** 稳定幂等键：与 out_bill_no 一一对应，键内不含 PII */
function resolveRequestNo(outBillNo) {
  return `${AUTO_PREFIX}${outBillNo}`;
}

async function writeAutoAudit(eventType, outBillNo, requestNo, detail) {
  const pool = getTenantConnection('global');
  const connection = await pool.getConnection();
  try {
    await connection.execute(
      `INSERT INTO payout_audit (event_type, request_no, out_bill_no, point_keys, detail)
       VALUES (?, ?, ?, ?, ?)`,
      [eventType, requestNo || null, outBillNo || null, null,
        String(detail || '').slice(0, 2000)]
    );
  } catch {
    // 审计失败不阻断发放，由对账脚本的流水完整性判据兜底发现
  } finally {
    connection.release();
  }
}

/** 只读查自动发放单（重复 identity 时 obligation 已 claimed，靠此回放而不重复出金） */
async function findAutoOrder(requestNo) {
  const pool = getTenantConnection('global');
  const connection = await pool.getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT out_bill_no, state, dry_run FROM payout_orders WHERE request_no = ? LIMIT 1`,
      [requestNo]
    );
    return rows.length ? rows[0] : null;
  } catch {
    return null;
  } finally {
    connection.release();
  }
}

/** 与 requestPayout 同一口径：配置读取失败一律保持 dry_run */
async function resolveDryRun(brandTenantId) {
  try {
    const cfg = await Transfer.loadConfig(Number(brandTenantId));
    return !(cfg && Number(cfg.dry_run) === 0 && process.env.XIAOYI_PAYOUT_REAL === 'true');
  } catch {
    return true;
  }
}

/**
 * 按点自动发放。identity 通知成功后调用（也可由 issuePending 补偿调用）。
 * @returns {object} 结构化结果，永 reject
 */
async function issueByObligation(params) {
  const { bizType, bizRef, pointKey, trigger } = params || {};
  if (!bizType || !bizRef || !pointKey) {
    return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  }
  let outBillNo = null;
  let requestNo = null;
  try {
    const obligation = await Ledger.getObligationByPoint({ bizType, bizRef, pointKey });
    if (!obligation) return { ok: false, code: 'OBLIGATION_NOT_FOUND', status: 404 };
    if (obligation.payout_channel !== Ledger.CHANNEL_XIAOYI) {
      return { ok: false, code: 'CHANNEL_NOT_ENABLED', status: 403 };
    }
    outBillNo = Transfer.resolveOutBillNo({
      bizType: obligation.biz_type,
      bizRef: obligation.biz_ref,
      pointKey: obligation.point_key,
    });
    if (!outBillNo) return { ok: false, code: 'OUT_BILL_NO_UNAVAILABLE', status: 400 };
    requestNo = resolveRequestNo(outBillNo);
    // 重复 identity：obligation 已被自动发放 claim，按 AUTO-<out_bill_no> 回放，不重复出金。
    if (obligation.status !== Ledger.STATUS.PAYABLE) {
      const existing = await findAutoOrder(requestNo);
      if (existing) {
        return {
          ok: true, duplicate: true, out_bill_no: outBillNo, request_no: requestNo,
          dry_run: !!existing.dry_run, state: existing.state || '',
          ledger_status: obligation.status,
        };
      }
      return {
        ok: false, code: 'OBLIGATION_NOT_PAYABLE', status: 409,
        ledger_status: obligation.status,
      };
    }
    const receiver = resolveReceiver(obligation);
    if (!receiver) return { ok: false, code: 'IDENTITY_NOT_BOUND', status: 409 };

    const amountCents = Number(obligation.amount_cents);
    const brandTenantId = Number(obligation.brand_tenant_id);
    if (!(amountCents > 0) || !(brandTenantId > 0)) {
      return { ok: false, code: 'INVALID_LEDGER_PARAMS', status: 409 };
    }
    const mismatch = await assertReceiverBrand(obligation, receiver);
    if (mismatch) {
      await writeAutoAudit(AUDIT_FAILED, outBillNo, requestNo,
        `code=${mismatch.code} brand=${brandTenantId} trigger=${trigger || ''}`);
      return { ok: false, ...mismatch, out_bill_no: outBillNo, request_no: requestNo };
    }
    // 配置按品牌落行；无行或通道不匹配一律 fail-closed + 告警，不得静默挂应付
    let config = null;
    try {
      config = await Transfer.loadConfig(brandTenantId);
    } catch {
      config = null;
    }
    if (!config || config.payout_channel !== Ledger.CHANNEL_XIAOYI) {
      await writeAutoAudit(AUDIT_FAILED, outBillNo, requestNo,
        `code=BRAND_CONFIG_MISSING brand=${brandTenantId} trigger=${trigger || ''}`);
      return { ok: false, code: 'BRAND_CONFIG_MISSING', status: 403,
        out_bill_no: outBillNo, request_no: requestNo };
    }
    const dryRun = await resolveDryRun(brandTenantId);

    const created = await Ledger.createPayoutOrder({
      requestNo,
      outBillNo,
      obligationIds: [Number(obligation.id)],
      amountCents,
      brandTenantId,
      receiver,
      payoutChannel: obligation.payout_channel,
      dryRun,
    });
    if (!created.ok) {
      await writeAutoAudit(AUDIT_FAILED, outBillNo, requestNo,
        `code=${created.code} trigger=${trigger || ''}`);
      return { ok: false, code: created.code, status: created.status || 500, out_bill_no: outBillNo };
    }
    if (created.duplicate) {
      await writeAutoAudit(AUDIT_ISSUED, outBillNo, requestNo,
        `duplicate state=${created.state || ''} trigger=${trigger || ''}`);
      return {
        ok: true, duplicate: true, out_bill_no: outBillNo, request_no: requestNo,
        dry_run: !!created.dry_run, state: created.state || '',
      };
    }

    const transfer = await Transfer.executeTransfer({
      brandTenantId, outBillNo, amountCents, receiver,
    });
    if (!transfer.ok) {
      // 发放单已 claim，不回滚：SYSTEM_ERROR 用原 out_bill_no 重试（禁止换号）
      await writeAutoAudit(AUDIT_FAILED, outBillNo, requestNo,
        `code=${transfer.code} trigger=${trigger || ''}`);
      return {
        ok: false, code: transfer.code, status: transfer.status || 502,
        out_bill_no: outBillNo, request_no: requestNo,
      };
    }
    if (!transfer.dry_run) {
      // A2 甲：免确认端点无回执，须同步关账 + 已付事实出站（内部告警留痕，绝不回滚）
      try {
        await PayoutIssuedCloser.recordAndClose(transfer, outBillNo);
      } catch {
        console.error('PayoutIssuanceService: 凭证/关账异常（不回滚已发出的钱）');
      }
    }
    await writeAutoAudit(AUDIT_ISSUED, outBillNo, requestNo,
      `issued dry_run=${!!transfer.dry_run} trigger=${trigger || ''}`);
    return {
      ok: true, duplicate: false, out_bill_no: outBillNo, request_no: requestNo,
      dry_run: !!transfer.dry_run, state: transfer.state || '',
    };
  } catch {
    await writeAutoAudit(AUDIT_FAILED, outBillNo, requestNo,
      `code=AUTO_ISSUE_EXCEPTION trigger=${trigger || ''}`);
    return { ok: false, code: 'AUTO_ISSUE_EXCEPTION', status: 500 };
  }
}

/**
 * 补偿扫描：已绑身份、仍 payable 的点（即 identity 成功但自动发放失败/漏发）。
 * 逐条交给 issueByObligation，靠 request_no 幂等保证不重复出金。
 * 用于 reconcile / 运维手动触发，不由 HTTP 端点暴露。
 */
async function issuePending(params) {
  const { brandTenantId, workerUserId, limit = 50 } = params || {};
  // 方案 1 硬闸门：补偿只能按「某工人已发起的一次提现」补发，
  // 没有 worker 就扫全库自动发放 = 绕过提现触发，必须物理堵死。
  const worker = Number(workerUserId);
  if (!(worker > 0)) {
    return { ok: false, code: 'WORKER_REQUIRED', scanned: 0 };
  }
  const pool = getTenantConnection('global');
  const connection = await pool.getConnection();
  let candidates = [];
  try {
    const brand = Number(brandTenantId);
    const brandClause = brand > 0 ? ' AND brand_tenant_id = ?' : '';
    const args = brand > 0 ? [worker, Ledger.STATUS.PAYABLE, Ledger.CHANNEL_XIAOYI, brand]
      : [worker, Ledger.STATUS.PAYABLE, Ledger.CHANNEL_XIAOYI];
    // mysql2 的 prepared execute 在该 MySQL 版本下不支持 LIMIT ?（ER_WRONG_ARGUMENTS），
    // 故把 limit 做整数钳制后内联；值来自 CLI，非用户字符串，无注入面。
    const safeLimit = Math.min(Math.max(Math.floor(Number(limit)) || 50, 1), 500);
    const [rows] = await connection.execute(
      `SELECT biz_type, biz_ref, point_key FROM payout_obligations
       WHERE worker_user_id = ? AND status = ? AND payout_channel = ?
         AND ((authorization_id IS NOT NULL AND authorization_id <> '')
              OR (worker_openid IS NOT NULL AND worker_openid <> ''))${brandClause}
       ORDER BY id ASC LIMIT ${safeLimit}`,
      args
    );
    candidates = rows || [];
  } catch {
    return { ok: false, code: 'LEDGER_UNAVAILABLE', scanned: 0 };
  } finally {
    connection.release();
  }
  // 只补「已被提现认领」的点；未认领的 payable 是正常挂账，不得自动发放。
  const claimed = await loadClaimedSet(worker, candidates);
  const claimedRows = candidates.filter(r => claimed.has(resolveClaimNo(worker, r.point_key)));
  const results = [];
  for (const row of claimedRows) {
    // 扫描结果是下划线列名，issueByObligation 入参是驼峰，必须显式映射
    results.push(await issueByObligation({
      bizType: row.biz_type,
      bizRef: row.biz_ref,
      pointKey: row.point_key,
      trigger: 'reconcile',
    }));
  }
  return {
    ok: true,
    scanned: claimedRows.length,
    unclaimed: candidates.length - claimedRows.length,
    issued: results.filter(r => r.ok && !r.duplicate).length,
    duplicate: results.filter(r => r.ok && r.duplicate).length,
    failed: results.filter(r => !r.ok).length,
    results,
  };
}

/**
 * 方案 1 提现触发入口（HTTP /finance/withdrawals 调用）。
 * 金额只由账本 SUM(amount_cents) 整数分派生，禁止调用方传金额或商户号；
 * 按 brand_tenant_id 分片统计，逐点入 X3b 异步队列（每点一笔，各自 loadConfig 选商户号）。
 * 一次提现可部分成功：成功的点走幂等回放，失败的点留在 payable 由 issuePending 补发。
 */
async function requestWorkerWithdrawal(params) {
  const { workerUserId, limit = 500 } = params || {};
  const worker = Number(workerUserId);
  if (!(worker > 0)) {
    return { ok: false, code: 'WORKER_REQUIRED', status: 400 };
  }
  const rows = await Ledger.listPayableByWorker({ workerUserId: worker, limit });
  if (!rows.length) {
    return { ok: true, empty: true, worker_user_id: worker, total_cents: 0,
      points: 0, brands: [], queued: 0, results: [] };
  }
  let totalCents = 0;
  const brands = new Map();
  for (const row of rows) {
    const cents = Number(row.amount_cents);
    const brand = Number(row.brand_tenant_id);
    if (!Number.isInteger(cents) || !(cents > 0) || !(brand > 0)) {
      return { ok: false, code: 'INVALID_LEDGER_AMOUNT', status: 409 };
    }
    totalCents += cents;
    const key = String(brand);
    const cur = brands.get(key) || { brand_tenant_id: brand, points: 0, amount_cents: 0 };
    cur.points += 1;
    cur.amount_cents += cents;
    brands.set(key, cur);
  }
  // 延迟 require：PayoutDispatchQueue 顶层 require 本模块，CJS 循环会得到空 exports
  const Queue = require('./PayoutDispatchQueue');
  const results = [];
  let queued = 0;
  let duplicates = 0;
  let rejected = 0;
  for (const row of rows) {
    const claimNo = resolveClaimNo(worker, row.point_key);
    const written = await writeClaimAudit(row.point_key, claimNo,
      row.brand_tenant_id, row.amount_cents);
    if (!written) {
      return { ok: false, code: 'CLAIM_AUDIT_UNAVAILABLE', status: 503,
        total_cents: totalCents, results };
    }
    const r = Queue.enqueue({
      bizType: row.biz_type, bizRef: row.biz_ref, pointKey: row.point_key,
    });
    results.push({ point_key: row.point_key, brand_tenant_id: Number(row.brand_tenant_id),
      amount_cents: Number(row.amount_cents), ...r });
    if (r.queued && !r.duplicate) queued++;
    else if (r.duplicate) duplicates++;
    else rejected++;
  }
  return {
    ok: true,
    worker_user_id: worker,
    total_cents: totalCents,
    points: rows.length,
    brands: [...brands.values()],
    queued, duplicates, rejected,
    results,
  };
}

module.exports = {
  resolveReceiver,
  resolveRequestNo,
  resolveDryRun,
  resolveClaimNo,
  assertReceiverBrand,
  issueByObligation,
  issuePending,
  requestWorkerWithdrawal,
  AUTO_PREFIX,
  CLAIM_PREFIX,
  AUDIT_ISSUED,
  AUDIT_FAILED,
  AUDIT_CLAIM,
};
