// backend/services/webhook/SaasPayoutNotifier.js
/**
 * 资金链审查 §4 ③：已付事实出站回写 SaaS（P0-2 跨侧账实不符）。
 *
 * 触发点：微信商家转账回执关账成功（PayoutLedgerService.closeByNotify，state=SUCCESS，
 * payout_obligations.status 置 paid）之后。小蚁侧账本自己关账，但 SaaS 侧
 * xiaoyi_payable_legs 此前永远停在 payable/notified —— 退券冲销的「已付人工追回」
 * 分支因此成了死分支。本服务把「已付」这一事实推过去，让两侧账实一致。
 *
 * 契约（与 SaaS 既有 4 个 xiaoyi webhook 端点同款对称签名，零新依赖）：
 *   POST {XIAOYI_PAYOUT_PAID_URL || https://api.ifyes.top/api/webhook/incoming/xiaoyi/payout-paid}
 *   X-Event-ID: PAID-<out_bill_no>   ← 幂等键，重试不换号（借鉴 Standard Webhooks msgId）
 *   X-Signature: sha256=<hex> of HMAC-SHA256(secret, `${timestamp}.${rawBody}`)
 *   X-Timestamp: Unix 秒；SaaS 侧 5 分钟容差 + timingSafeEqual 防重放/时序攻击
 *
 * 纪律（借鉴 svix worker：投递失败不回滚已完成的事务，留痕交对账补偿）：
 *   · 出站失败**不得影响**微信回执 ACK，也不得回滚已关账的 paid 状态；
 *   · 每次投递结果写 payout_audit（order.paid-notify / order.paid-notify-fail），
 *     小蚁对账 ⑦ 段据此抓「已付但未回写」的点；
 *   · 只发已付点的 point_key，不发 openid/PII；金额按分传整数。
 */
'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { getTenantConnection } = require('../../middleware/tenant');
const Crypto = require('../../utils/platformCrypto');
const Sign = require('../../utils/webhookSign');

const DEFAULT_TARGET =
  'https://api.ifyes.top/api/webhook/incoming/xiaoyi/payout-paid';
const RETRY_DELAYS_MS = [1000, 2000, 4000];
const EVENT_TYPE = 'order.loading.payable.paid';
const LEGACY_CODE = 'saas';

/**
 * T4.3：按品牌反查出资平台，解析 paid 回执目标。
 * 双轨：SaaS 保留旧 URL + 旧签名（接收端在另一仓库）；第三方走平台 callback_url + v2。
 */
async function resolvePaidTarget(pointKeys) {
  let connection;
  try {
    const pool = getTenantConnection('global');
    connection = await pool.getConnection();
    const marks = pointKeys.map(() => '?').join(',');
    const [rows] = await connection.execute(
      `SELECT brand_tenant_id FROM payout_obligations WHERE point_key IN (${marks}) LIMIT 1`,
      pointKeys
    );
    if (!rows.length || !(Number(rows[0].brand_tenant_id) > 0)) {
      return { ok: false, code: 'BRAND_UNAVAILABLE' };
    }
    const brand = Number(rows[0].brand_tenant_id);
    const [platforms] = await connection.execute(
      `SELECT code, api_secret, api_secret_next, callback_url, status
       FROM third_party_platforms WHERE owner_tenant_id = ? AND status = 1 LIMIT 1`,
      [brand]
    );
    if (!platforms.length || !platforms[0].api_secret) {
      return { ok: false, code: 'PLATFORM_UNAVAILABLE' };
    }
    // 凭据加密灰度：本服务直查 SQL（不经模型），必须显式把 enc:v2 密文解回明文，
    // 否则会拿密文去签 HMAC，SaaS 侧验签必 401、已付事实回写断链。
    const p = Crypto.decryptPlatformRow(platforms[0]);
    // 发布顺序红线：接收端上双验签后由 XIAOYI_WEBHOOK_SIGN_V2=1 把 SaaS 也切 v2；
    // 默认保持 legacy 双轨，绝不抢跑。URL 仍按平台归属，不随签名开关漂移。
    const isSaas = p.code === LEGACY_CODE;
    const legacy = isSaas && !Sign.useV2();
    const url = isSaas ? targetUrl() : (p.callback_url || null);
    if (!url) return { ok: false, code: 'NO_CALLBACK_URL' };
    return {
      ok: true, url, legacy,
      secrets: [p.api_secret, p.api_secret_next].filter(Boolean),
    };
  } catch (e) {
    return { ok: false, code: 'TARGET_RESOLVE_FAILED', message: e.message };
  } finally {
    if (connection) connection.release();
  }
}

function targetUrl() {
  return process.env.XIAOYI_PAYOUT_PAID_URL || DEFAULT_TARGET;
}

function buildSignature(secret, timestamp, payloadString) {
  return (
    'sha256=' +
    crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${payloadString}`)
      .digest('hex')
  );
}

function eventIdFor(outBillNo) {
  return `PAID-${outBillNo}`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function writeAudit(eventType, outBillNo, pointKeys, detail) {
  let connection;
  try {
    const pool = getTenantConnection('global');
    connection = await pool.getConnection();
    await connection.execute(
      `INSERT INTO payout_audit (event_type, request_no, out_bill_no, point_keys, detail)
       VALUES (?, ?, ?, ?, ?)`,
      [eventType, null, outBillNo, JSON.stringify(pointKeys || []), String(detail || '').slice(0, 2000)]
    );
  } catch {
    // 审计失败不阻断投递；对账 ⑦ 段会因缺留痕而红灯，属于可发现故障
  } finally {
    if (connection) connection.release();
  }
}

/** 按 point_key 取已付点事实（不猜列，用 SELECT * 再挑字段） */
async function loadPoints(pointKeys) {
  if (!Array.isArray(pointKeys) || pointKeys.length === 0) return [];
  let connection;
  try {
    const pool = getTenantConnection('global');
    connection = await pool.getConnection();
    const marks = pointKeys.map(() => '?').join(',');
    const [rows] = await connection.execute(
      `SELECT * FROM payout_obligations WHERE point_key IN (${marks})`,
      pointKeys
    );
    return rows.map(r => ({
      point_key: r.point_key,
      biz_type: r.biz_type || 'loading_fee',
      biz_ref: r.biz_ref || null,
      amount_cents: Number(r.amount_cents || 0),
    }));
  } catch {
    return [];
  } finally {
    if (connection) connection.release();
  }
}

/**
 * 出站投递（fire-and-forget 由调用方决定，本函数自身可 await）。
 * @param {{outBillNo: string, pointKeys: string[]}} params
 * @returns {Promise<{ok:boolean, code?:string, delivered?:boolean}>}
 */
async function notifyPaid(params = {}, httpClient = axios) {
  const { outBillNo, pointKeys } = params;
  if (!outBillNo || !Array.isArray(pointKeys) || pointKeys.length === 0) {
    return { ok: false, code: 'INVALID_PARAMS' };
  }

  // T4.3：按品牌反查出资平台（不再用环境单密钥 + 写死 SaaS URL）
  const target = await resolvePaidTarget(pointKeys);
  if (!target.ok) {
    await writeAudit('order.paid-notify-fail', outBillNo, pointKeys, target.code);
    return { ok: false, code: target.code };
  }

  const points = await loadPoints(pointKeys);
  const payload = {
    event_type: EVENT_TYPE,
    out_bill_no: outBillNo,
    points: points.length ? points : pointKeys.map(k => ({ point_key: k })),
  };
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const eventId = eventIdFor(outBillNo);
  // 双轨签名：默认 SaaS 旧串；XIAOYI_WEBHOOK_SIGN_V2=1 后 SaaS 也切 v2（eventId 进签名）
  const signature = target.legacy
    ? buildSignature(target.secrets[0], timestamp, rawBody)
    : Sign.sign(target.secrets[0], timestamp, eventId, rawBody);
  const headers = {
    'Content-Type': 'application/json',
    'X-Event-ID': eventId,
    'X-Signature': signature,
    'X-Timestamp': timestamp,
  };

  let lastError = '';
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const res = await httpClient.post(target.url, rawBody, {
        headers,
        timeout: 8000,
        validateStatus: () => true,
      });
      if (res.status === 200 && res.data && res.data.success) {
        await writeAudit('order.paid-notify', outBillNo, pointKeys, `delivered points=${points.length}`);
        return { ok: true, delivered: true };
      }
      lastError = `HTTP ${res.status}`;
    } catch (e) {
      lastError = e.message || 'request_failed';
    }
    if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
  }
  await writeAudit('order.paid-notify-fail', outBillNo, pointKeys, lastError);
  return { ok: false, code: 'DELIVERY_FAILED', delivered: false };
}

module.exports = {
  notifyPaid,
  resolvePaidTarget,
  buildSignature,
  eventIdFor,
  targetUrl,
  EVENT_TYPE,
  RETRY_DELAYS_MS,
};
