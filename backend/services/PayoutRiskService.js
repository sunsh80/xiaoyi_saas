// backend/services/PayoutRiskService.js
/**
 * T5 欠付风控与工人救济（小蚁侧）
 *
 * 第一性原理：账本锁只是承诺，承诺会违约。
 *   风控 = 让违约可见（失败标记聚合视图） + 让违约方停止扩张风险（阈值停派）；
 *   救济 = 让已干完活的工人拿得到钱（可查 / 可催 / 可兜底）。
 *
 * 归属口径（关键）：风险敞口按**平台维度**汇总，归属键是 orders.payer_platform_code
 * ——即 T2.2 服务端反查品牌时用的同一权威来源。按品牌分别算会漏：
 * 一个平台绑 3 个出资品牌、每个 99 元，合计 297 元却都不触发。
 * 无法归属的存量应付（如 SaaS 老链路 biz_ref 不是小蚁 order_no）单列 unattributed，
 * 不计入平台敞口、不触发停派，但必须在视图里可见（不隐藏事实）。
 *
 * 借鉴的开源机制（T5.0 选型，未引入任何依赖）：
 *   · daftar-debt-notebook（backend/ledger.py aging_buckets、app.py over_limit）：
 *     超额只标记不隐藏、账龄可见、催缴只准备文本不自动发送；
 *   · Creditra / Odoo credit hold 状态机：冻结只阻断"新增额度占用"，
 *     回款/关账/追偿在冻结期间仍必须允许，否则债务人永远还不了钱（死锁）。
 *   不引库理由：Python/SQLite demo（4 次提交、无 LICENSE）、OPL-1 商业许可、
 *   Rust/Soroban 合约，与 Node/Express/MySQL 技术栈和依赖成本全不匹配。
 *
 * 纪律：参数化 SQL、连接 finally release、审计不落 PII、冻结不自动解除。
 */
'use strict';

const { getTenantConnection } = require('../middleware/tenant');
const PayoutLedgerService = require('./PayoutLedgerService');
const ThirdPartyPlatform = require('../models/ThirdPartyPlatform');
const OrderCallback = require('../models/OrderCallback');
const StatusCallbackService = require('./StatusCallbackService');
const axios = require('axios');

const CHANNEL_XIAOYI = 'xiaoyi';
const CHANNEL_RESCUE = 'xiaoyi_rescue';
const STATUS_ACTIVE = 1;
const STATUS_SUSPENDED = 2;
const EVENT_OVERDUE = 'order.loading.payable.overdue';
const DEFAULT_OVERDUE_DAYS = 7;
const DEFAULT_CREDIT_LIMIT_CENTS = 10000;
const OPEN_STATUSES = ['payable', 'claimed'];

async function getConnection() {
  const pool = getTenantConnection('global');
  return await pool.getConnection();
}

async function writeAudit(connection, eventType, data) {
  try {
    await connection.execute(
      `INSERT INTO payout_audit (event_type, request_no, out_bill_no, point_keys, detail)
       VALUES (?, ?, ?, ?, ?)`,
      [eventType, (data && data.requestNo) || null, (data && data.outBillNo) || null,
        Array.isArray(data && data.pointKeys) ? JSON.stringify(data.pointKeys) : null,
        (data && data.detail) ? String(data.detail).slice(0, 2000) : null]
    );
  } catch {
    // 审计失败不阻断主流程，由风险视图的失败标记聚合兜底发现
  }
}

function ageDays(createdAt, now = Date.now()) {
  if (!createdAt) return 0;
  const t = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((now - t) / 86400000));
}

/** 平台配置（status IN (1,2)，冻结平台也要出现在视图里；不暴露 api_secret） */
async function listPlatformConfigs(connection) {
  const [rows] = await connection.execute(
    `SELECT code, status, credit_limit_cents, overdue_days, rescue_after_days
     FROM third_party_platforms WHERE status IN (?, ?) ORDER BY code ASC`,
    [STATUS_ACTIVE, STATUS_SUSPENDED]
  );
  return (rows || []).map(r => ({
    platform_code: r.code,
    status: Number(r.status),
    credit_limit_cents: Number(r.credit_limit_cents) > 0
      ? Number(r.credit_limit_cents) : DEFAULT_CREDIT_LIMIT_CENTS,
    overdue_days: Number(r.overdue_days) > 0 ? Number(r.overdue_days) : DEFAULT_OVERDUE_DAYS,
    rescue_after_days: Number(r.rescue_after_days) > 0 ? Number(r.rescue_after_days) : 15,
  }));
}

/** 按平台汇总敞口（JOIN 权威归属键），同时返回无法归属的存量应付 */
async function collectExposure(connection, now = Date.now()) {
  const [grouped] = await connection.execute(
    `SELECT ord.payer_platform_code AS platform_code,
            COUNT(*) AS payable_count,
            COALESCE(SUM(ob.amount_cents), 0) AS exposure_cents,
            MIN(ob.created_at) AS oldest_at
     FROM payout_obligations ob
     JOIN orders ord ON ord.order_no = ob.biz_ref
     WHERE ob.status IN (?, ?)
       AND ord.payer_platform_code IS NOT NULL AND ord.payer_platform_code <> ''
     GROUP BY ord.payer_platform_code`,
    OPEN_STATUSES
  );
  const [orphan] = await connection.execute(
    `SELECT COUNT(*) AS payable_count, COALESCE(SUM(ob.amount_cents), 0) AS exposure_cents
     FROM payout_obligations ob
     LEFT JOIN orders ord ON ord.order_no = ob.biz_ref
     WHERE ob.status IN (?, ?)
       AND (ord.id IS NULL OR ord.payer_platform_code IS NULL OR ord.payer_platform_code = '')`,
    OPEN_STATUSES
  );
  const byCode = {};
  for (const row of grouped || []) {
    byCode[row.platform_code] = {
      payable_count: Number(row.payable_count) || 0,
      exposure_cents: Number(row.exposure_cents) || 0,
      oldest_age_days: ageDays(row.oldest_at, now),
    };
  }
  const orphanRow = (orphan && orphan[0]) || {};
  return {
    byCode,
    unattributed: {
      payable_count: Number(orphanRow.payable_count) || 0,
      exposure_cents: Number(orphanRow.exposure_cents) || 0,
    },
  };
}

/**
 * 失败标记三处聚合（A 节要求平台可见）：
 *   ① 审计 payout.auto.failed（发放尝试失败，detail 记 code/状态，不落 PII）
 *   ② payout_orders.state=failed（微信回执终态）
 *   ③ 关账失败回退 payable（审计 order.close 的 next=failed，未丢失、可重试）
 */
async function collectFailureMarkers(connection) {
  const [auditRows] = await connection.execute(
    `SELECT COUNT(*) AS n, MAX(created_at) AS latest_at FROM payout_audit
     WHERE event_type = ?`,
    ['payout.auto.failed']
  );
  const [latestRows] = await connection.execute(
    `SELECT detail FROM payout_audit WHERE event_type = ? ORDER BY id DESC LIMIT 1`,
    ['payout.auto.failed']
  );
  const [orderRows] = await connection.execute(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total
     FROM payout_orders WHERE state = ?`,
    ['failed']
  );
  const [fallbackRows] = await connection.execute(
    `SELECT COUNT(*) AS n FROM payout_audit
     WHERE event_type = ? AND detail LIKE ?`,
    ['order.close', '%next=failed%']
  );
  const a = (auditRows && auditRows[0]) || {};
  const o = (orderRows && orderRows[0]) || {};
  const f = (fallbackRows && fallbackRows[0]) || {};
  const latest = (latestRows && latestRows[0]) || {};
  return {
    audit_failed: {
      count: Number(a.n) || 0,
      latest_code: latest.detail ? String(latest.detail).slice(0, 200) : null,
      latest_at: a.latest_at ? new Date(a.latest_at).toISOString() : null,
    },
    failed_orders: { count: Number(o.n) || 0, total_cents: Number(o.total) || 0 },
    fallback_payable: {
      count: Number(f.n) || 0,
      description: '关账失败后 obligation 回退 payable，可重试，未丢失',
    },
  };
}

/** 按平台汇总失败发放单与 open 追偿（按品牌反查平台，多平台共享品牌会各记一次） */
async function collectPlatformFailures(connection) {
  const [orders] = await connection.execute(
    `SELECT tp.code AS platform_code, COUNT(*) AS n,
            COALESCE(SUM(po.amount_cents), 0) AS total
     FROM payout_orders po
     JOIN third_party_platforms tp ON tp.owner_tenant_id = po.brand_tenant_id
     WHERE po.state = ? GROUP BY tp.code`,
    ['failed']
  );
  const [claims] = await connection.execute(
    `SELECT platform_code, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total
     FROM rescue_claims WHERE status = ? GROUP BY platform_code`,
    ['open']
  );
  const [audits] = await connection.execute(
    `SELECT tp.code AS platform_code, COUNT(*) AS n
     FROM payout_audit pa
     JOIN payout_orders po ON po.out_bill_no = pa.out_bill_no
     JOIN third_party_platforms tp ON tp.owner_tenant_id = po.brand_tenant_id
     WHERE pa.event_type = ? GROUP BY tp.code`,
    ['payout.auto.failed']
  );
  const [fallbacks] = await connection.execute(
    `SELECT tp.code AS platform_code, COUNT(*) AS n
     FROM payout_audit pa
     JOIN payout_orders po ON po.out_bill_no = pa.out_bill_no
     JOIN third_party_platforms tp ON tp.owner_tenant_id = po.brand_tenant_id
     WHERE pa.event_type = ? AND pa.detail LIKE ? GROUP BY tp.code`,
    ['order.close', '%next=failed%']
  );
  const merge = (rows, countKey, totalKey) => {
    const out = {};
    for (const r of rows || []) {
      out[r.platform_code] = out[r.platform_code] || {};
      out[r.platform_code][countKey] = Number(r.n) || 0;
      if (totalKey) out[r.platform_code][totalKey] = Number(r.total) || 0;
    }
    return out;
  };
  return {
    orders: merge(orders, 'failed_orders_count', 'failed_orders_cents'),
    claims: merge(claims, 'open_claims_count', 'open_claims_cents'),
    audits: merge(audits, 'audit_failed_count'),
    fallbacks: merge(fallbacks, 'fallback_payable_count'),
  };
}

async function listClaims(connection, limit = 100) {
  const safeLimit = Math.min(Math.max(Math.floor(Number(limit)) || 100, 1), 500);
  const [rows] = await connection.execute(
    `SELECT id, platform_code, obligation_id, point_key, rescue_out_bill_no,
            amount_cents, status, approved_by, approved_at
     FROM rescue_claims ORDER BY id DESC LIMIT ${safeLimit}`
  );
  return (rows || []).map(r => ({
    id: Number(r.id),
    platform_code: r.platform_code,
    obligation_id: r.obligation_id == null ? null : Number(r.obligation_id),
    point_key: r.point_key || null,
    rescue_out_bill_no: r.rescue_out_bill_no || null,
    amount_cents: Number(r.amount_cents) || 0,
    status: r.status,
    approved_by: r.approved_by == null ? null : Number(r.approved_by),
    approved_at: r.approved_at ? new Date(r.approved_at).toISOString() : null,
  }));
}

/** T5.1 风险视图 */
async function getRiskView(platformCode) {
  const connection = await getConnection();
  try {
    const configs = await listPlatformConfigs(connection);
    const exposure = await collectExposure(connection);
    const markers = await collectFailureMarkers(connection);
    const failures = await collectPlatformFailures(connection);
    const claims = await listClaims(connection);
    // 平台级失败计数依赖 payout_audit.out_bill_no → payout_orders → 品牌 → 平台反查；
    // 无 out_bill_no 的审计仍能进全局 failure_markers，但平台级会偏低。
    // 差额单列，避免"视图里看不到"被误读成"没有失败"。
    const attributedAudit = Object.values(failures.audits)
      .reduce((s, x) => s + (Number(x.audit_failed_count) || 0), 0);
    const attributedFallback = Object.values(failures.fallbacks)
      .reduce((s, x) => s + (Number(x.fallback_payable_count) || 0), 0);
    const platforms = configs.map(cfg => {
      const e = exposure.byCode[cfg.platform_code] ||
        { payable_count: 0, exposure_cents: 0, oldest_age_days: 0 };
      const f = failures.orders[cfg.platform_code] || {};
      const cl = failures.claims[cfg.platform_code] || {};
      const au = failures.audits[cfg.platform_code] || {};
      const fb = failures.fallbacks[cfg.platform_code] || {};
      return {
        ...cfg,
        ...e,
        over_limit: e.exposure_cents >= cfg.credit_limit_cents,
        failed_orders_count: f.failed_orders_count || 0,
        failed_orders_cents: f.failed_orders_cents || 0,
        audit_failed_count: au.audit_failed_count || 0,
        latest_failed_code: markers.audit_failed.latest_code,
        fallback_payable_count: fb.fallback_payable_count || 0,
        open_claims_count: cl.open_claims_count || 0,
        open_claims_cents: cl.open_claims_cents || 0,
      };
    });
    return {
      ok: true,
      generated_at: new Date().toISOString(),
      platforms: platformCode
        ? platforms.filter(p => p.platform_code === platformCode) : platforms,
      failure_markers: markers,
      unattributed_failure_markers: {
        audit_failed: Math.max(0, (markers.audit_failed.count || 0) - attributedAudit),
        fallback_payable: Math.max(0, (markers.fallback_payable.count || 0) - attributedFallback),
        description: '审计无 out_bill_no 或无法反查品牌→平台，未计入平台级计数；全局 failure_markers 仍完整',
      },
      unattributed: exposure.unattributed,
      claims: platformCode
        ? claims.filter(c => c.platform_code === platformCode) : claims,
    };
  } catch (e) {
    console.error('PayoutRiskService.getRiskView error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * T5.2 风控扫描：敞口 ≥ 额度 且 最早一笔账龄 > overdue_days → SUSPENDED。
 * 账龄条件是设计稿 §5.5.7 B 的口径：给正常结算留窗口，避免刚派单就误冻。
 * 冻结只挡新派单（apiKeyAuth 已实现 403 PLATFORM_SUSPENDED），不挡回款/关账/追偿。
 */
async function scanAndSuspend(now = Date.now()) {
  const connection = await getConnection();
  try {
    const configs = await listPlatformConfigs(connection);
    const exposure = await collectExposure(connection, now);
    const suspended = [];
    const unchanged = [];
    let total = 0;
    for (const cfg of configs) {
      const e = exposure.byCode[cfg.platform_code] ||
        { payable_count: 0, exposure_cents: 0, oldest_age_days: 0 };
      total += e.exposure_cents;
      const shouldSuspend = cfg.status === STATUS_ACTIVE
        && e.exposure_cents >= cfg.credit_limit_cents
        && e.oldest_age_days > cfg.overdue_days;
      if (!shouldSuspend) {
        unchanged.push(cfg.platform_code);
        continue;
      }
      const [result] = await connection.execute(
        `UPDATE third_party_platforms SET status = ? WHERE code = ? AND status = ?`,
        [STATUS_SUSPENDED, cfg.platform_code, STATUS_ACTIVE]
      );
      await writeAudit(connection, 'payout.risk.suspend', {
        detail: `code=${cfg.platform_code}, exposure_cents=${e.exposure_cents}, limit=${cfg.credit_limit_cents}, age_days=${e.oldest_age_days}`,
      });
      if (result && result.affectedRows > 0) suspended.push(cfg.platform_code);
      else unchanged.push(cfg.platform_code);
    }
    return {
      ok: true, scanned: configs.length, suspended, unchanged,
      exposure_cents: total,
    };
  } catch (e) {
    console.error('PayoutRiskService.scanAndSuspend error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** T5.2 恢复：敞口 < 额度 + 无 open 追偿 + 管理员显式调用，三者缺一不可 */
async function unsuspend(platformCode) {
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT code, status, credit_limit_cents FROM third_party_platforms WHERE code = ? LIMIT 1`,
      [platformCode]
    );
    const cfg = (rows && rows[0]) || null;
    if (!cfg) return { ok: false, code: 'PLATFORM_NOT_FOUND', status: 404 };
    if (Number(cfg.status) !== STATUS_SUSPENDED) {
      return { ok: false, code: 'NOT_SUSPENDED', status: 409 };
    }
    const exposure = await collectExposure(connection);
    const e = exposure.byCode[platformCode] ||
      { payable_count: 0, exposure_cents: 0, oldest_age_days: 0 };
    const limit = Number(cfg.credit_limit_cents) > 0
      ? Number(cfg.credit_limit_cents) : DEFAULT_CREDIT_LIMIT_CENTS;
    if (e.exposure_cents >= limit) {
      return { ok: false, code: 'EXPOSURE_NOT_CLEARED', status: 409,
        message: `敞口 ${e.exposure_cents} 分仍未降到额度 ${limit} 分以下` };
    }
    const [claimRows] = await connection.execute(
      `SELECT COUNT(*) AS n FROM rescue_claims WHERE platform_code = ? AND status = ?`,
      [platformCode, 'open']
    );
    const openClaims = Number((claimRows && claimRows[0] && claimRows[0].n) || 0);
    if (openClaims > 0) {
      return { ok: false, code: 'OPEN_RESCUE_CLAIMS', status: 409,
        message: `仍有 ${openClaims} 笔追偿未 recovered` };
    }
    const [result] = await connection.execute(
      `UPDATE third_party_platforms SET status = ? WHERE code = ? AND status = ?`,
      [STATUS_ACTIVE, platformCode, STATUS_SUSPENDED]
    );
    if (!result || result.affectedRows === 0) {
      return { ok: false, code: 'UNSUSPEND_CONFLICT', status: 409 };
    }
    await writeAudit(connection, 'payout.risk.unsuspend', {
      detail: `code=${platformCode}, exposure_cents=${e.exposure_cents}`,
    });
    return { ok: true, platform_code: platformCode, status: STATUS_ACTIVE };
  } catch (e) {
    console.error('PayoutRiskService.unsuspend error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * T5.4 救济②可催：出站事件 order.loading.payable.overdue。
 * 复用 StatusCallbackService.deliver → webhookSign v2 统一签名 + order_callbacks 重投。
 * 载体订单取该平台最早一笔逾期应付对应的订单（order_callbacks.order_id 有外键）。
 * 只通知、不动钱、不自动解封；系统不自动发钱。
 */
async function sendOverdueNotice(platformCode, note, httpClient = axios) {
  try {
    const platform = await ThirdPartyPlatform.findByCode(platformCode);
    if (!platform) return { ok: false, code: 'PLATFORM_NOT_FOUND', status: 404 };
    const callbackUrl = platform.callback_url;
    if (!callbackUrl) return { ok: false, code: 'NO_CALLBACK_URL', status: 400 };

    const connection = await getConnection();
    let carrier;
    let exposureCents = 0;
    try {
      const [rows] = await connection.execute(
        `SELECT ord.id AS order_id, ord.order_no, ord.payer_platform_code, ob.created_at
         FROM payout_obligations ob
         JOIN orders ord ON ord.order_no = ob.biz_ref
         WHERE ob.status IN (?, ?) AND ord.payer_platform_code = ?
         ORDER BY ob.created_at ASC LIMIT 1`,
        [...OPEN_STATUSES, platformCode]
      );
      carrier = (rows && rows[0]) || null;
      if (carrier) {
        const [sumRows] = await connection.execute(
          `SELECT COALESCE(SUM(ob.amount_cents), 0) AS exposure_cents
           FROM payout_obligations ob
           JOIN orders ord ON ord.order_no = ob.biz_ref
           WHERE ob.status IN (?, ?) AND ord.payer_platform_code = ?`,
          [...OPEN_STATUSES, platformCode]
        );
        exposureCents = Number((sumRows && sumRows[0] && sumRows[0].exposure_cents) || 0);
      }
    } finally {
      connection.release();
    }
    if (!carrier) return { ok: false, code: 'NO_OVERDUE_EXPOSURE', status: 400 };

    const eventId = `${EVENT_OVERDUE}_${platformCode}_${Date.now()}`;
    const payload = {
      event_type: EVENT_OVERDUE,
      platform_code: platformCode,
      exposure_cents: exposureCents,
      oldest_order_no: carrier.order_no,
      note: note ? String(note).slice(0, 500) : null,
    };
    const callbackId = await OrderCallback.create({
      order_id: carrier.order_id,
      callback_url: callbackUrl,
      event_type: EVENT_OVERDUE,
      payload: { ...payload, _eventId: eventId, _platformCode: platformCode },
      status: 'pending',
    });
    const delivered = await StatusCallbackService.deliver(callbackId, httpClient);
    return { ok: true, callback_id: callbackId, event_type: EVENT_OVERDUE, delivered };
  } catch (e) {
    console.error('PayoutRiskService.sendOverdueNotice error:', e.message);
    return { ok: false, code: 'NOTICE_FAILED', status: 500, message: e.message };
  }
}

/**
 * T5.5 救济③可兜底：人工审批，系统不得自动触发。
 * 判据：平台已 SUSPENDED、obligation 逾期 ≥ rescue_after_days、仍 payable/claimed
 *       且通道为 xiaoyi、归属平台与入参一致、无同点 open 追偿记录。
 * 审批后 channel 改 xiaoyi_rescue（常规发放 fail-closed 不再碰它，防重复出金），
 * 生成 rescue_claims(open)。实际代付由管理员线下完成，再 confirmRescuePaid 关账。
 */
async function approveRescue(params, adminUserId, now = Date.now()) {
  const { platform_code: platformCode, obligation_id: obligationId,
    rescue_out_bill_no: outBillNo } = params || {};
  const obId = Number(obligationId);
  if (!platformCode || !(obId > 0)) {
    return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  }
  const connection = await getConnection();
  try {
    const [pRows] = await connection.execute(
      `SELECT code, status, rescue_after_days FROM third_party_platforms WHERE code = ? LIMIT 1`,
      [platformCode]
    );
    const platform = (pRows && pRows[0]) || null;
    if (!platform) return { ok: false, code: 'PLATFORM_NOT_FOUND', status: 404 };
    if (Number(platform.status) !== STATUS_SUSPENDED) {
      return { ok: false, code: 'PLATFORM_NOT_SUSPENDED', status: 409 };
    }
    const days = Number(platform.rescue_after_days) > 0 ? Number(platform.rescue_after_days) : 15;

    const [oRows] = await connection.execute(
      `SELECT ob.id, ob.point_key, ob.amount_cents, ob.status, ob.payout_channel,
              ob.created_at, ob.biz_ref, ord.payer_platform_code
       FROM payout_obligations ob
       LEFT JOIN orders ord ON ord.order_no = ob.biz_ref
       WHERE ob.id = ? LIMIT 1`,
      [obId]
    );
    const ob = (oRows && oRows[0]) || null;
    if (!ob) return { ok: false, code: 'OBLIGATION_NOT_FOUND', status: 404 };
    // 归属校验：不能拿 A 平台的审批去兜底 B 平台的点
    if (ob.payer_platform_code !== platformCode) {
      return { ok: false, code: 'OBLIGATION_PLATFORM_MISMATCH', status: 409 };
    }
    // 先查追偿台账：重复审批要报出真实原因，别被"通道已改"掩盖
    const [cRows] = await connection.execute(
      `SELECT COUNT(*) AS n FROM rescue_claims
       WHERE obligation_id = ? AND status = ?`,
      [obId, 'open']
    );
    if (Number((cRows && cRows[0] && cRows[0].n) || 0) > 0) {
      return { ok: false, code: 'CLAIM_ALREADY_OPEN', status: 409 };
    }
    if (!OPEN_STATUSES.includes(ob.status) || ob.payout_channel !== CHANNEL_XIAOYI) {
      return { ok: false, code: 'OBLIGATION_NOT_RESCUABLE', status: 409 };
    }
    if (ageDays(ob.created_at, now) < days) {
      return { ok: false, code: 'RESCUE_NOT_DUE', status: 409,
        message: `账龄未达 rescue_after_days=${days}` };
    }

    await connection.beginTransaction();
    try {
      const [updated] = await connection.execute(
        `UPDATE payout_obligations SET payout_channel = ?
         WHERE id = ? AND payout_channel = ? AND status IN (?, ?)`,
        [CHANNEL_RESCUE, obId, CHANNEL_XIAOYI, ...OPEN_STATUSES]
      );
      if (!updated || updated.affectedRows === 0) {
        await connection.rollback();
        return { ok: false, code: 'OBLIGATION_NOT_RESCUABLE', status: 409 };
      }
      const [ins] = await connection.execute(
        `INSERT INTO rescue_claims
         (platform_code, obligation_id, point_key, rescue_out_bill_no, amount_cents,
          status, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
        [platformCode, obId, ob.point_key || null,
          outBillNo ? String(outBillNo).slice(0, 128) : null,
          Number(ob.amount_cents) || 0, 'open',
          Number(adminUserId) > 0 ? Number(adminUserId) : null]
      );
      await writeAudit(connection, 'payout.rescue.approved', {
        pointKeys: [ob.point_key],
        detail: `code=${platformCode}, obligation_id=${obId}, amount_cents=${ob.amount_cents}, approved_by=${adminUserId || ''}`,
      });
      await connection.commit();
      return { ok: true, claim_id: Number(ins.insertId), platform_code: platformCode,
        amount_cents: Number(ob.amount_cents) || 0, status: 'open' };
    } catch (e) {
      try { await connection.rollback(); } catch { /* 已回滚 */ }
      throw e;
    }
  } catch (e) {
    console.error('PayoutRiskService.approveRescue error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** 确认线下代付完成并关账；追偿记录保持 open，直到 confirmClaimRecovered */
async function confirmRescuePaid(claimId) {
  const id = Number(claimId);
  if (!(id > 0)) return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  const connection = await getConnection();
  try {
    const [cRows] = await connection.execute(
      `SELECT id, platform_code, obligation_id, point_key, amount_cents, status
       FROM rescue_claims WHERE id = ? LIMIT 1`,
      [id]
    );
    const claim = (cRows && cRows[0]) || null;
    if (!claim) return { ok: false, code: 'CLAIM_NOT_FOUND', status: 404 };
    if (claim.status !== 'open') {
      return { ok: false, code: 'CLAIM_NOT_OPEN', status: 409 };
    }
    const [oRows] = await connection.execute(
      `SELECT id, status, payout_channel FROM payout_obligations WHERE id = ? LIMIT 1`,
      [claim.obligation_id]
    );
    const ob = (oRows && oRows[0]) || null;
    if (!ob || ob.payout_channel !== CHANNEL_RESCUE || !OPEN_STATUSES.includes(ob.status)) {
      return { ok: false, code: 'OBLIGATION_NOT_RESCUE_PENDING', status: 409 };
    }
    await connection.beginTransaction();
    try {
      await connection.execute(
        `UPDATE payout_obligations SET status = ? WHERE id = ? AND status IN (?, ?)`,
        ['paid', claim.obligation_id, ...OPEN_STATUSES]
      );
      await writeAudit(connection, 'payout.rescue.paid', {
        pointKeys: [claim.point_key],
        detail: `claim_id=${id}, code=${claim.platform_code}, amount_cents=${claim.amount_cents}`,
      });
      await connection.commit();
      return { ok: true, claim_id: id, obligation_id: Number(claim.obligation_id),
        status: 'paid', claim_status: 'open' };
    } catch (e) {
      try { await connection.rollback(); } catch { /* 已回滚 */ }
      throw e;
    }
  } catch (e) {
    console.error('PayoutRiskService.confirmRescuePaid error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** 确认追偿回款（open → recovered）；未 recovered 的 open 记录阻断解封 */
async function confirmClaimRecovered(claimId) {
  const id = Number(claimId);
  if (!(id > 0)) return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT id, platform_code, amount_cents, status FROM rescue_claims WHERE id = ? LIMIT 1`,
      [id]
    );
    const claim = (rows && rows[0]) || null;
    if (!claim) return { ok: false, code: 'CLAIM_NOT_FOUND', status: 404 };
    if (claim.status !== 'open') return { ok: false, code: 'CLAIM_NOT_OPEN', status: 409 };
    const [result] = await connection.execute(
      `UPDATE rescue_claims SET status = ? WHERE id = ? AND status = ?`,
      ['recovered', id, 'open']
    );
    if (!result || result.affectedRows === 0) {
      return { ok: false, code: 'CLAIM_NOT_OPEN', status: 409 };
    }
    await writeAudit(connection, 'payout.claim.recovered', {
      detail: `claim_id=${id}, code=${claim.platform_code}, amount_cents=${claim.amount_cents}`,
    });
    return { ok: true, claim_id: id, status: 'recovered' };
  } catch (e) {
    console.error('PayoutRiskService.confirmClaimRecovered error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** T5.3 救济①可查：工人名下 payable（金额只从账本派生，worker_user_id 唯一过滤维度） */
async function listPayableForWorker(workerUserId, now = Date.now()) {
  const items = await PayoutLedgerService.listPayableByWorker({ workerUserId });
  if (!items.length) return { ok: true, items: [], count: 0, total_cents: 0 };
  const ids = items.map(i => Number(i.id)).filter(n => n > 0);
  const refs = [...new Set(items.map(i => i.biz_ref).filter(Boolean))];
  const connection = await getConnection();
  let overdueByCode = {};
  let payerByRef = {};
  try {
    if (refs.length) {
      const marks = refs.map(() => '?').join(',');
      const [rows] = await connection.execute(
        `SELECT ord.order_no, ord.payer_platform_code, tp.overdue_days
         FROM orders ord
         LEFT JOIN third_party_platforms tp ON tp.code = ord.payer_platform_code
         WHERE ord.order_no IN (${marks})`,
        refs
      );
      for (const r of rows || []) {
        payerByRef[r.order_no] = r.payer_platform_code || null;
        if (r.payer_platform_code) {
          overdueByCode[r.payer_platform_code] = Number(r.overdue_days) > 0
            ? Number(r.overdue_days) : DEFAULT_OVERDUE_DAYS;
        }
      }
    }
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      const [created] = await connection.execute(
        `SELECT id, created_at, biz_ref FROM payout_obligations WHERE id IN (${marks})`,
        ids
      );
      const byId = {};
      for (const r of created || []) byId[Number(r.id)] = r;
      for (const item of items) {
        const row = byId[Number(item.id)];
        item.created_at = row && row.created_at ? row.created_at : null;
        if (!item.biz_ref && row) item.biz_ref = row.biz_ref;
      }
    }
  } catch (e) {
    console.error('PayoutRiskService.listPayableForWorker error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
  const result = items.map(item => {
    const code = payerByRef[item.biz_ref] || null;
    const days = ageDays(item.created_at, now);
    const threshold = code && overdueByCode[code] ? overdueByCode[code] : DEFAULT_OVERDUE_DAYS;
    return {
      id: Number(item.id),
      biz_type: item.biz_type,
      biz_ref: item.biz_ref,
      point_key: item.point_key,
      amount_cents: Number(item.amount_cents) || 0,
      brand_tenant_id: Number(item.brand_tenant_id) || 0,
      payer_platform_code: code,
      payout_channel: item.payout_channel,
      status: item.status,
      age_days: days,
      overdue: days > threshold,
      created_at: item.created_at ? new Date(item.created_at).toISOString() : null,
    };
  });
  return {
    ok: true, items: result, count: result.length,
    total_cents: result.reduce((sum, i) => sum + i.amount_cents, 0),
  };
}

module.exports = {
  getRiskView,
  scanAndSuspend,
  unsuspend,
  sendOverdueNotice,
  approveRescue,
  confirmRescuePaid,
  confirmClaimRecovered,
  listPayableForWorker,
  ageDays,
  CHANNEL_RESCUE,
  EVENT_OVERDUE,
  DEFAULT_OVERDUE_DAYS,
  DEFAULT_CREDIT_LIMIT_CENTS,
};
