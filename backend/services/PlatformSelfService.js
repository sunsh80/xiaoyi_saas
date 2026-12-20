// backend/services/PlatformSelfService.js
/**
 * T6.3/T6.4 派单方自助 + 商户号绑定审批（小蚁侧）
 *
 * 第一性原理：派单方自助的边界是「改自己的配置、看自己的账」，
 * 绝不碰到身份权威源（owner_tenant_id）、额度、状态、密钥与出金开关。
 * 归属校验一律用 API Key 绑定的平台（req.thirdPartyPlatform.code），
 * 路径里的 code 只是展示键，不符即 403，杜绝 A 平台改 B 平台。
 *
 * 商户号审批三条硬约束（T4 遗留 + T6.3 拍板）：
 *   1. 凭证不落明文：只存 key_ref 引用名，body 带 encrypted_key 直接 400；
 *   2. 主体名由服务端按 owner_tenant_id 反查 tenants.name，不接受调用方声明；
 *   3. 通过后写 wechat_mch_transfer_config 强制 dry_run=1，真实出金由管理员单独打开。
 *
 * 纪律：参数化 SQL、连接 finally release、Controller 不写 SQL、不打印密钥/PII。
 */
'use strict';

const { getTenantConnection } = require('../middleware/tenant');
const PayoutLedgerService = require('./PayoutLedgerService');

const FORBIDDEN_UPDATE_FIELDS = [
  'status', 'credit_limit_cents', 'overdue_days', 'rescue_after_days',
  'api_key', 'api_key_hash', 'api_key_prefix', 'api_secret', 'api_secret_next', 'owner_tenant_id',
  'dry_run', 'real_enabled', 'funding_mch_ref', 'code', 'id',
];
const ALLOWED_UPDATE_FIELDS = ['name', 'callback_url', 'subscribed_events'];
const DEFAULT_EVENTS = [
  'order.assigned', 'order.in_progress', 'order.completed', 'order.cancelled',
  'order.loading.payable.overdue',
];

async function getConnection() {
  const pool = getTenantConnection('global');
  return await pool.getConnection();
}

async function writeAudit(connection, eventType, detail) {
  try {
    await connection.execute(
      `INSERT INTO payout_audit (event_type, detail) VALUES (?, ?)`,
      [eventType, String(detail || '').slice(0, 2000)]
    );
  } catch {
    // 审计失败不阻断主流程，由风险视图兜底发现
  }
}

function assertOwnCode(code, platform) {
  if (!platform || !platform.code || String(code) !== String(platform.code)) {
    return { ok: false, code: 'PLATFORM_CODE_MISMATCH', status: 403,
      message: '路径平台编码与 API Key 所属平台不符' };
  }
  return null;
}

function sanitizePlatform(row) {
  if (!row) return null;
  let events = DEFAULT_EVENTS;
  if (row.subscribed_events) {
    try {
      const parsed = typeof row.subscribed_events === 'string'
        ? JSON.parse(row.subscribed_events) : row.subscribed_events;
      if (Array.isArray(parsed)) events = parsed;
    } catch { /* 脏值回落默认订阅 */ }
  }
  return {
    id: Number(row.id),
    code: row.code,
    name: row.name,
    owner_tenant_id: row.owner_tenant_id == null ? null : Number(row.owner_tenant_id),
    callback_url: row.callback_url || null,
    subscribed_events: events,
    credit_limit_cents: Number(row.credit_limit_cents) || 10000,
    overdue_days: Number(row.overdue_days) || 7,
    rescue_after_days: Number(row.rescue_after_days) || 15,
    status: Number(row.status),
  };
}

async function loadPlatform(connection, code) {
  const [rows] = await connection.execute(
    `SELECT id, code, name, owner_tenant_id, callback_url, subscribed_events,
            credit_limit_cents, overdue_days, rescue_after_days, status
     FROM third_party_platforms WHERE code = ? LIMIT 1`,
    [code]
  );
  return (rows && rows[0]) || null;
}

/** T6.4 自助查看（不回显密钥） */
async function getPlatform(code, platform) {
  const denied = assertOwnCode(code, platform);
  if (denied) return denied;
  const connection = await getConnection();
  try {
    const row = await loadPlatform(connection, code);
    return { ok: true, platform: sanitizePlatform(row) };
  } catch (e) {
    console.error('PlatformSelfService.getPlatform error:', e.message);
    return { ok: false, code: 'PLATFORM_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** T6.4 自助维护：白名单字段，带任何管理员专属字段直接 400 */
async function updatePlatform(code, body, platform) {
  const denied = assertOwnCode(code, platform);
  if (denied) return denied;
  const data = body || {};
  const forbidden = FORBIDDEN_UPDATE_FIELDS.filter(k => Object.prototype.hasOwnProperty.call(data, k));
  if (forbidden.length) {
    return { ok: false, code: 'FORBIDDEN_FIELDS', status: 400,
      message: `以下字段不可自助修改: ${forbidden.join(', ')}` };
  }
  const unknown = Object.keys(data).filter(k => !ALLOWED_UPDATE_FIELDS.includes(k));
  if (unknown.length) {
    return { ok: false, code: 'UNKNOWN_FIELDS', status: 400,
      message: `未知字段: ${unknown.join(', ')}` };
  }
  if (data.callback_url !== undefined && data.callback_url !== null && data.callback_url !== '') {
    if (!/^https?:\/\/[^\s]+$/i.test(String(data.callback_url))) {
      return { ok: false, code: 'INVALID_CALLBACK_URL', status: 400 };
    }
  }
  if (data.subscribed_events !== undefined) {
    if (!Array.isArray(data.subscribed_events) || data.subscribed_events.some(e => typeof e !== 'string')) {
      return { ok: false, code: 'INVALID_SUBSCRIBED_EVENTS', status: 400 };
    }
  }
  const fields = [];
  const values = [];
  if (data.name !== undefined) { fields.push('name = ?'); values.push(String(data.name).slice(0, 100)); }
  if (data.callback_url !== undefined) { fields.push('callback_url = ?'); values.push(data.callback_url || null); }
  if (data.subscribed_events !== undefined) {
    fields.push('subscribed_events = ?'); values.push(JSON.stringify(data.subscribed_events));
  }
  if (!fields.length) return { ok: false, code: 'NO_FIELDS_TO_UPDATE', status: 400 };
  values.push(code);
  const connection = await getConnection();
  try {
    await connection.execute(
      `UPDATE third_party_platforms SET ${fields.join(', ')} WHERE code = ?`, values
    );
    await writeAudit(connection, 'platform.self.update', `code=${code}, fields=${fields.join('|')}`);
    const row = await loadPlatform(connection, code);
    return { ok: true, platform: sanitizePlatform(row) };
  } catch (e) {
    console.error('PlatformSelfService.updatePlatform error:', e.message);
    return { ok: false, code: 'PLATFORM_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** T6.3 商户号绑定申请（凭证只存引用名，主体名服务端反查） */
async function applyMchBinding(code, body, platform) {
  const denied = assertOwnCode(code, platform);
  if (denied) return denied;
  const data = body || {};
  if (Object.prototype.hasOwnProperty.call(data, 'encrypted_key')) {
    return { ok: false, code: 'CREDENTIAL_NOT_ACCEPTED', status: 400,
      message: '不接受密钥/密文，请在外部密钥管理系统加密后只提交 key_ref 引用名' };
  }
  const mchId = String(data.mch_id || '').trim();
  const appId = String(data.app_id || '').trim();
  if (!/^\d{8,32}$/.test(mchId)) return { ok: false, code: 'INVALID_MCH_ID', status: 400 };
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(appId)) return { ok: false, code: 'INVALID_APP_ID', status: 400 };
  const keyRef = data.key_ref ? String(data.key_ref).trim() : null;
  if (keyRef && !/^[A-Za-z0-9_:-]{1,255}$/.test(keyRef)) {
    return { ok: false, code: 'INVALID_KEY_REF', status: 400 };
  }
  const connection = await getConnection();
  try {
    const cfg = await loadPlatform(connection, code);
    if (!cfg) return { ok: false, code: 'PLATFORM_NOT_FOUND', status: 404 };
    // 主体名权威源：平台绑定租户的 name，绝不用 body.entity_name
    const [tenantRows] = await connection.execute(
      `SELECT name FROM tenants WHERE id = ? LIMIT 1`, [cfg.owner_tenant_id]
    );
    if (!tenantRows.length) {
      return { ok: false, code: 'OWNER_TENANT_NOT_FOUND', status: 409 };
    }
    const entityName = tenantRows[0].name;
    if (data.entity_name && String(data.entity_name).trim() !== String(entityName).trim()) {
      return { ok: false, code: 'ENTITY_NAME_MISMATCH', status: 400,
        message: '主体名称由服务端反查，不接受自行声明' };
    }
    const [dup] = await connection.execute(
      `SELECT id FROM mch_bindings WHERE platform_code = ? AND status = ? LIMIT 1`,
      [code, 'pending']
    );
    if (dup.length) return { ok: false, code: 'APPLICATION_ALREADY_PENDING', status: 409 };
    const [taken] = await connection.execute(
      `SELECT id FROM mch_bindings WHERE mch_id = ? AND status = ? AND platform_code <> ? LIMIT 1`,
      [mchId, 'approved', code]
    );
    if (taken.length) return { ok: false, code: 'MCH_ALREADY_BOUND', status: 409 };
    const [result] = await connection.execute(
      `INSERT INTO mch_bindings
       (platform_code, mch_id, app_id, serial_no, key_ref, entity_name, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [code, mchId, appId, data.serial_no ? String(data.serial_no).slice(0, 128) : null,
        keyRef, entityName]
    );
    await writeAudit(connection, 'mch.binding.apply', `code=${code}, mch_id=${mchId}, entity=${entityName}`);
    return { ok: true, id: Number(result.insertId), platform_code: code,
      status: 'pending', entity_name: entityName, key_ref: keyRef };
  } catch (e) {
    console.error('PlatformSelfService.applyMchBinding error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** T6.4 发放汇总（品牌只从平台 owner 反查，不接受调用方传品牌） */
async function getPayouts(code, platform) {
  const denied = assertOwnCode(code, platform);
  if (denied) return denied;
  const brand = Number(platform && platform.owner_tenant_id);
  if (!(brand > 0)) {
    return { ok: false, code: 'OWNER_TENANT_NOT_BOUND', status: 403 };
  }
  const result = await PayoutLedgerService.summarize(brand);
  if (!result.ok) {
    return { ok: false, code: result.code || 'LEDGER_UNAVAILABLE', status: 503,
      message: result.message };
  }
  return { ok: true, brand_tenant_id: brand,
    obligations: result.obligations || [], orders: result.orders || [] };
}

/** T6.3 管理端：申请列表（不回显凭证引用以外的敏感信息） */
async function listBindings(status) {
  const connection = await getConnection();
  try {
    const params = [];
    let where = '';
    if (status && ['pending', 'approved', 'rejected'].includes(status)) {
      where = 'WHERE status = ?';
      params.push(status);
    }
    const [rows] = await connection.execute(
      `SELECT id, platform_code, mch_id, app_id, serial_no, key_ref, entity_name,
              status, approved_by, approved_at, reject_reason, created_at
       FROM mch_bindings ${where} ORDER BY id DESC LIMIT 200`, params
    );
    return { ok: true, items: rows || [] };
  } catch (e) {
    console.error('PlatformSelfService.listBindings error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * T6.3 管理端审批通过（人工动作，系统不自动放行）。
 * 写 wechat_mch_transfer_config 强制 dry_run=1；主体一致性由服务端比对 + 管理员人工核验材料。
 */
async function approveBinding(id, adminUserId) {
  const n = Number(id);
  if (!(n > 0)) return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT * FROM mch_bindings WHERE id = ? LIMIT 1`, [n]
    );
    const b = (rows && rows[0]) || null;
    if (!b) return { ok: false, code: 'BINDING_NOT_FOUND', status: 404 };
    if (b.status !== 'pending') {
      return { ok: false, code: 'BINDING_NOT_PENDING', status: 409 };
    }
    const [pRows] = await connection.execute(
      `SELECT code, owner_tenant_id FROM third_party_platforms WHERE code = ? LIMIT 1`,
      [b.platform_code]
    );
    const p = (pRows && pRows[0]) || null;
    if (!p || !(Number(p.owner_tenant_id) > 0)) {
      return { ok: false, code: 'PLATFORM_NOT_MIGRATED', status: 409 };
    }
    // 服务端基础主体核验：申请时 entity_name 来自 tenants.name，这里再比对一次防篡改
    const [tRows] = await connection.execute(
      `SELECT name FROM tenants WHERE id = ? LIMIT 1`, [p.owner_tenant_id]
    );
    if (!tRows.length || String(tRows[0].name).trim() !== String(b.entity_name || '').trim()) {
      return { ok: false, code: 'ENTITY_MISMATCH', status: 409,
        message: '商户主体与派单方企业主体不一致，需人工核验' };
    }
    const keyRef = b.key_ref || `MCHKEY-${b.platform_code}-${n}`;
    const keyPath = `/etc/xiaoyi/mch/${keyRef.replace(/[^A-Za-z0-9_:-]/g, '_')}.pem`;
    await connection.beginTransaction();
    try {
      await connection.execute(
        `INSERT INTO wechat_mch_transfer_config
         (brand_tenant_id, mch_id, app_id, serial_no, key_path, api_v3_key_ref,
          transfer_scene_id, transfer_notify_url, payout_channel, dry_run, status)
         VALUES (?, ?, ?, ?, ?, ?, '1009', NULL, 'xiaoyi', 1, 1)
         ON DUPLICATE KEY UPDATE
           mch_id = VALUES(mch_id), app_id = VALUES(app_id),
           serial_no = VALUES(serial_no), key_path = VALUES(key_path),
           api_v3_key_ref = VALUES(api_v3_key_ref), payout_channel = 'xiaoyi',
           dry_run = 1, status = 1`,
        [p.owner_tenant_id, b.mch_id, b.app_id, b.serial_no || '', keyPath, keyRef]
      );
      const [upd] = await connection.execute(
        `UPDATE mch_bindings SET status = ?, approved_by = ?, approved_at = NOW()
         WHERE id = ? AND status = ?`,
        ['approved', Number(adminUserId) > 0 ? Number(adminUserId) : null, n, 'pending']
      );
      if (!upd || upd.affectedRows === 0) {
        await connection.rollback();
        return { ok: false, code: 'BINDING_NOT_PENDING', status: 409 };
      }
      await writeAudit(connection, 'mch.binding.approved',
        `binding_id=${n}, code=${b.platform_code}, brand=${p.owner_tenant_id}, dry_run=1, approved_by=${adminUserId || ''}`);
      await connection.commit();
      return { ok: true, id: n, platform_code: b.platform_code,
        brand_tenant_id: Number(p.owner_tenant_id), dry_run: 1 };
    } catch (e) {
      try { await connection.rollback(); } catch { /* 已回滚 */ }
      throw e;
    }
  } catch (e) {
    console.error('PlatformSelfService.approveBinding error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** T6.3 管理端驳回 */
async function rejectBinding(id, reason, adminUserId) {
  const n = Number(id);
  if (!(n > 0)) return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT id, status, platform_code FROM mch_bindings WHERE id = ? LIMIT 1`, [n]
    );
    const b = (rows && rows[0]) || null;
    if (!b) return { ok: false, code: 'BINDING_NOT_FOUND', status: 404 };
    if (b.status !== 'pending') return { ok: false, code: 'BINDING_NOT_PENDING', status: 409 };
    const [upd] = await connection.execute(
      `UPDATE mch_bindings SET status = ?, approved_by = ?, approved_at = NOW(),
              reject_reason = ? WHERE id = ? AND status = ?`,
      ['rejected', Number(adminUserId) > 0 ? Number(adminUserId) : null,
        reason ? String(reason).slice(0, 500) : null, n, 'pending']
    );
    if (!upd || upd.affectedRows === 0) {
      return { ok: false, code: 'BINDING_NOT_PENDING', status: 409 };
    }
    await writeAudit(connection, 'mch.binding.rejected',
      `binding_id=${n}, code=${b.platform_code}, approved_by=${adminUserId || ''}`);
    return { ok: true, id: n, status: 'rejected' };
  } catch (e) {
    console.error('PlatformSelfService.rejectBinding error:', e.message);
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

module.exports = {
  getPlatform, updatePlatform, applyMchBinding, getPayouts,
  listBindings, approveBinding, rejectBinding,
  assertOwnCode, FORBIDDEN_UPDATE_FIELDS, ALLOWED_UPDATE_FIELDS, DEFAULT_EVENTS,
};
