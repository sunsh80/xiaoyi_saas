// backend/services/PayoutIssuanceService.js
/**
 * P2-6d X3a：identity 解锁后自动发放（用户 2026-12-17 19:11 拍板 A）
 *
 * 语义：下单即按点挂应付（无身份）→ 该点完成回传推 identity 更新 → 身份绑定成功
 *      即由本服务自动发起商家转账，「这个点一伙人干，干完就给钱」，逐点独立。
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

const { getTenantConnection } = require('../middleware/tenant');
const Ledger = require('./PayoutLedgerService');
const Transfer = require('./MchTransferService');

const AUTO_PREFIX = 'AUTO-';
const AUDIT_ISSUED = 'payout.auto';
const AUDIT_FAILED = 'payout.auto.failed';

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
      try {
        await Ledger.recordTransferIssued({
          outBillNo,
          transferBillNo: transfer.transfer_bill_no,
          packageInfo: transfer.package_info,
          state: transfer.state,
        });
      } catch {
        // 凭证落库失败只告警：钱已发出，不得因此回滚
        console.error('PayoutIssuanceService: 凭证落库异常（不回滚已发出的钱）');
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
  const { brandTenantId, limit = 50 } = params || {};
  const pool = getTenantConnection('global');
  const connection = await pool.getConnection();
  let candidates = [];
  try {
    const brand = Number(brandTenantId);
    const clause = brand > 0 ? ' AND brand_tenant_id = ?' : '';
    const args = brand > 0 ? [brand] : [];
    // mysql2 的 prepared execute 在该 MySQL 版本下不支持 LIMIT ?（ER_WRONG_ARGUMENTS），
    // 故把 limit 做整数钳制后内联；值来自 CLI，非用户字符串，无注入面。
    const safeLimit = Math.min(Math.max(Math.floor(Number(limit)) || 50, 1), 500);
    const [rows] = await connection.execute(
      `SELECT biz_type, biz_ref, point_key FROM payout_obligations
       WHERE status = ? AND payout_channel = ?
         AND ((authorization_id IS NOT NULL AND authorization_id <> '')
              OR (worker_openid IS NOT NULL AND worker_openid <> ''))${clause}
       ORDER BY id ASC LIMIT ${safeLimit}`,
      [Ledger.STATUS.PAYABLE, Ledger.CHANNEL_XIAOYI, ...args]
    );
    candidates = rows || [];
  } catch {
    return { ok: false, code: 'LEDGER_UNAVAILABLE', scanned: 0 };
  } finally {
    connection.release();
  }
  const results = [];
  for (const row of candidates) {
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
    scanned: candidates.length,
    issued: results.filter(r => r.ok && !r.duplicate).length,
    duplicate: results.filter(r => r.ok && r.duplicate).length,
    failed: results.filter(r => !r.ok).length,
    results,
  };
}

module.exports = {
  resolveReceiver,
  resolveRequestNo,
  resolveDryRun,
  issueByObligation,
  issuePending,
  AUTO_PREFIX,
  AUDIT_ISSUED,
  AUDIT_FAILED,
};
