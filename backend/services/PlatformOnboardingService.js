// backend/services/PlatformOnboardingService.js
/**
 * T6.1/T6.2 派单方入驻与激活（复用调用方事务连接，保证同事务落库）
 *
 * 流程：
 *   小程序勾选"我是派单方" → tenantRegister 事务内写
 *     tenants(status=0) + users(status=0) + third_party_platforms(status=0)；
 *   管理员 approveTenant 事务内激活 tenants/users，并激活平台、生成 API 凭据，
 *   凭据只在本次审批响应里一次性展示，之后不回显、不进日志、不落审计。
 *
 * 纪律：SQL 只在服务层；连接由调用方事务持有（本服务不 release）；
 *       密钥用 crypto.randomBytes 生成（见 utils/platformCredentials.js）。
 */
'use strict';

const { generatePair } = require('../utils/platformCredentials');
const { prepareCredentialFields } = require('../utils/platformCrypto');

const DEFAULT_EVENTS = [
  'order.assigned', 'order.in_progress', 'order.completed', 'order.cancelled',
  'order.loading.payable.overdue',
];

function normalizePlatformParams(body, tenantCode) {
  const data = body || {};
  const name = String(data.platform_name || '').trim();
  if (!name) return { ok: false, code: 'MISSING_PLATFORM_NAME' };
  const rawCode = String(data.platform_code || '').trim();
  const code = rawCode || `tp_${String(tenantCode).toLowerCase()}`;
  if (!/^[a-z0-9_]{2,50}$/.test(code)) {
    return { ok: false, code: 'INVALID_PLATFORM_CODE' };
  }
  const callbackUrl = String(data.callback_url || '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(callbackUrl)) {
    return { ok: false, code: 'INVALID_CALLBACK_URL' };
  }
  let events = DEFAULT_EVENTS;
  if (data.subscribed_events !== undefined) {
    if (!Array.isArray(data.subscribed_events) || data.subscribed_events.some(e => typeof e !== 'string')) {
      return { ok: false, code: 'INVALID_SUBSCRIBED_EVENTS' };
    }
    events = data.subscribed_events;
  }
  return { ok: true, params: {
    name: name.slice(0, 100), code, callbackUrl: callbackUrl.slice(0, 500), events,
  } };
}

/**
 * 事务内创建待审批平台。
 * api_key/api_secret 是 NOT NULL UNIQUE 列，入驻期用明确无效的占位值，
 * status=0 让 findByApiKey(status IN (1,2)) 查不到，fail-closed 不会误放行。
 */
async function createPendingPlatform(connection, params, tenantId, tenantCode) {
  const [dup] = await connection.execute(
    `SELECT id FROM third_party_platforms WHERE code = ? LIMIT 1`, [params.code]
  );
  if (dup.length) return { ok: false, code: 'PLATFORM_CODE_TAKEN', status: 409 };
  const [result] = await connection.execute(
    `INSERT INTO third_party_platforms
     (name, code, api_key, api_secret, callback_url, owner_tenant_id,
      subscribed_events, credit_limit_cents, overdue_days, rescue_after_days, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 10000, 7, 15, 0)`,
    [params.name, params.code, `PENDING_${tenantCode}`, `PENDING_SECRET_${tenantCode}`,
      params.callbackUrl, tenantId, JSON.stringify(params.events)]
  );
  return { ok: true, id: Number(result.insertId), code: params.code, status: 0 };
}

/** 事务内激活平台并生成凭据；已激活（有真实密钥）不重复生成，防重复审批重置密钥 */
async function activatePlatform(connection, tenantId) {
  const [rows] = await connection.execute(
    `SELECT id, code, status, api_key FROM third_party_platforms
     WHERE owner_tenant_id = ? ORDER BY id ASC LIMIT 1`, [tenantId]
  );
  const platform = (rows && rows[0]) || null;
  if (!platform) return { ok: true, platform: null, credentials: null };
  if (Number(platform.status) !== 0) {
    return { ok: true, platform: { id: Number(platform.id), code: platform.code }, credentials: null };
  }
  const pair = generatePair();
  // 凭据落库口径统一到 platformCrypto：有密钥则密文 + hash + 前缀，无密钥保持明文（灰度可回滚）
  const cred = prepareCredentialFields(pair);
  await connection.execute(
    `UPDATE third_party_platforms
     SET status = 1, api_key = ?, api_key_hash = ?, api_key_prefix = ?, api_secret = ? WHERE id = ?`,
    [cred.api_key, cred.api_key_hash, cred.api_key_prefix, cred.api_secret, platform.id]
  );
  return {
    ok: true,
    platform: { id: Number(platform.id), code: platform.code },
    credentials: { api_key: pair.apiKey, api_secret: pair.apiSecret,
      notice: '仅本次展示，请立即保存；之后不回显、不进日志' },
  };
}

module.exports = {
  normalizePlatformParams, createPendingPlatform, activatePlatform, DEFAULT_EVENTS,
};
