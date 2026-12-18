// backend/services/MchTransferAuthorizationService.js
/**
 * A2 甲：微信商家转账「免确认收款授权」链路（2026-12-18 14:12 用户拍板）
 *
 * 官方链路（doc 4015901167 / 4015930512 / 4014399423 / 4014399371）：
 *   发起免确认收款授权 → package_info → 小程序 wx.requestMerchantTransfer 拉起授权页
 *   → 商户单号查询授权结果（state=TAKING_EFFECT + authorization_id）→ 持久化
 *   → 出金走 /transfer-bills/transfer（由 MchTransferService.resolveTransferEndpoint 分流）
 *
 * 安全口径（对抗式审查后定）：
 *   · **不信任回调明文**：authorization_notify_url 只作官方必填的触发信号，
 *     授权是否生效以「商户单号查询授权结果」接口为唯一权威源，避免编造回调字段名；
 *   · 平台证书验签方案被否决：小蚁无平台证书体系，引入即新增证书轮换运维依赖
 *     （对比 hookdeck/webhook-skills express 示例、baaxl9vh/nest-wechat，均为
 *      serial→平台公钥映射 + 5 分钟防重放，技术栈与现有零依赖结构不匹配）；
 *   · openid 只从 users 表按登录工人取，brand_tenant_id 只从服务端环境取：
 *     前端不得指定收款人身份或商户号，杜绝越权授权；
 *   · out_authorization_no 按 (brand, workerUserId) 稳定哈希，键内不含 PII；
 *     已生效授权直接复用，不重复发起（官方同场景在途授权单上限 5 个）；
 *   · 授权不转钱，不受 XIAOYI_PAYOUT_REAL 双开关限制（A2 本就是开窗前置），
 *     但必须 config.ready（私钥/序列号/商户号/AppID 齐）且 payout_channel=xiaoyi。
 *
 * 纪律：参数化 SQL、连接 finally release、脏值返回可判定 code、不打印密钥/PII。
 */
'use strict';

const crypto = require('crypto');
const { getTenantConnection } = require('../middleware/tenant');
const Transfer = require('./MchTransferService');

// 官方要求 HTTPS 公网、不带参数。对应 nginx `location ^~ /xy/` → 3001 的
// /api/v1/payments/wechat/authorization-notify（见设计文档 §7.27.3）。
const AUTHORIZATION_NOTIFY_URL =
  'https://api.ifyes.top/xy/api/v1/payments/wechat/authorization-notify';
const BRAND_ENV = 'XIAOYI_PAYOUT_BRAND_TENANT_ID';
const DEFAULT_BRAND_TENANT_ID = 76;

const STATE = {
  WAIT_USER_CONFIRM: 'WAIT_USER_CONFIRM',
  TAKING_EFFECT: 'TAKING_EFFECT',
  CLOSED: 'CLOSED',
};

async function getConnection() {
  const pool = getTenantConnection('global');
  return await pool.getConnection();
}

/** 品牌租户只从服务端环境取，绝不接受前端入参（payment-merchant-routing 红线） */
function resolveBrandTenantId() {
  const n = Number(process.env[BRAND_ENV] || DEFAULT_BRAND_TENANT_ID);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 商户侧授权单号：稳定哈希，键内不含 PII，一个用户账号对应唯一生效授权 */
function resolveOutAuthorizationNo(params) {
  const { brandTenantId, workerUserId } = params || {};
  if (!(Number(brandTenantId) > 0) || !(Number(workerUserId) > 0)) return null;
  const digest = crypto
    .createHash('sha256')
    .update(`${Number(brandTenantId)}:${Number(workerUserId)}`)
    .digest('hex')
    .slice(0, 16)
    .toUpperCase();
  return `XYAUTH${digest}`;
}

/** 组装发起授权请求体；纯函数便于判据测试 */
function buildAuthorizationBody(config, params) {
  const { outAuthorizationNo, openid, userDisplayName, notifyUrl, sceneId } = params || {};
  if (!config || !outAuthorizationNo || !openid) return null;
  const body = {
    out_authorization_no: String(outAuthorizationNo),
    appid: config.app_id,
    openid: String(openid),
    transfer_scene_id: String(sceneId || config.transfer_scene_id || '1009'),
    user_display_name: String(userDisplayName || '').slice(0, 32),
    authorization_notify_url: notifyUrl || AUTHORIZATION_NOTIFY_URL,
  };
  if (!body.appid || !/^[A-Za-z0-9]{1,32}$/.test(body.out_authorization_no)) return null;
  if (!body.user_display_name || /[^\x20-\x7E]/.test(body.user_display_name)) return null;
  if (!/^https:\/\//.test(body.authorization_notify_url) ||
      body.authorization_notify_url.includes('?')) return null;
  return body;
}

/** 读取登录工人的 openid；不接收前端 openid */
async function loadWorkerOpenid(connection, workerUserId) {
  const [rows] = await connection.execute(
    `SELECT id, openid FROM users WHERE id = ? AND role = 'worker' LIMIT 1`,
    [Number(workerUserId)]
  );
  return rows.length && rows[0].openid ? String(rows[0].openid) : null;
}

/** 本地已生效授权（供 identity 接线与幂等复用） */
async function findActive(connection, outAuthorizationNo) {
  const [rows] = await connection.execute(
    `SELECT id, out_authorization_no, authorization_id, state, worker_user_id, brand_tenant_id
     FROM payout_authorizations WHERE out_authorization_no = ? LIMIT 1`,
    [outAuthorizationNo]
  );
  return rows.length ? rows[0] : null;
}

/** 按工人查已生效授权单号：identity 通知缺 authorization_id 时由小蚁侧补齐 */
async function findActiveByWorker(params) {
  const { brandTenantId, workerUserId } = params || {};
  const outNo = resolveOutAuthorizationNo({ brandTenantId, workerUserId });
  if (!outNo) return null;
  const connection = await getConnection();
  try {
    const row = await findActive(connection, outNo);
    return row && row.state === STATE.TAKING_EFFECT && row.authorization_id
      ? String(row.authorization_id) : null;
  } catch {
    return null;
  } finally {
    connection.release();
  }
}

async function upsertAuthorization(connection, row) {
  await connection.execute(
    `INSERT INTO payout_authorizations
       (brand_tenant_id, worker_user_id, out_authorization_no, openid,
        authorization_id, state, transfer_scene_id, authorize_time, close_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       state = VALUES(state),
       authorization_id = IF(VALUES(authorization_id) IS NOT NULL,
                            VALUES(authorization_id), authorization_id),
       authorize_time = IF(VALUES(authorize_time) IS NOT NULL,
                           VALUES(authorize_time), authorize_time),
       close_reason = VALUES(close_reason)`,
    [Number(row.brandTenantId), Number(row.workerUserId), row.outAuthorizationNo,
      row.openid || '', row.authorizationId || null, row.state,
      row.sceneId || '1009', row.authorizeTime || null, row.closeReason || null]
  );
}

async function writeNotifyAudit(eventType, detail) {
  const connection = await getConnection();
  try {
    await connection.execute(
      `INSERT INTO payout_audit (event_type, request_no, out_bill_no, point_keys, detail)
       VALUES (?, ?, ?, ?, ?)`,
      [eventType, null, null, null, String(detail || '').slice(0, 2000)]
    );
  } catch {
    // 审计失败不阻断 ACK，由对账判据兜底发现
  } finally {
    connection.release();
  }
}

async function resolveContext(workerUserId) {
  if (!(Number(workerUserId) > 0)) {
    return { error: { ok: false, code: 'INVALID_WORKER', status: 400 } };
  }
  const brandTenantId = resolveBrandTenantId();
  if (!brandTenantId) {
    return { error: { ok: false, code: 'BRAND_TENANT_UNAVAILABLE', status: 503 } };
  }
  let config;
  try {
    config = await Transfer.loadConfig(brandTenantId);
  } catch {
    return { error: { ok: false, code: 'CONFIG_UNAVAILABLE', status: 503 } };
  }
  if (!config || config.payout_channel !== 'xiaoyi') {
    return { error: { ok: false, code: 'MCH_CONFIG_MISSING_OR_CHANNEL_MISMATCH', status: 403 } };
  }
  if (!config.ready) {
    return { error: { ok: false, code: 'MCH_CREDENTIAL_NOT_READY', status: 501 } };
  }
  const outAuthorizationNo = resolveOutAuthorizationNo({ brandTenantId, workerUserId });
  if (!outAuthorizationNo) {
    return { error: { ok: false, code: 'INVALID_WORKER', status: 400 } };
  }
  return { brandTenantId, config, outAuthorizationNo };
}

/**
 * 发起免确认收款授权。返回 package_info 供小程序 wx.requestMerchantTransfer 调起。
 * 已生效授权直接复用，不重复发起（官方在途授权单上限 5 个）。
 */
async function createAuthorization(params) {
  const { workerUserId } = params || {};
  const ctx = await resolveContext(workerUserId);
  if (ctx.error) return ctx.error;
  const connection = await getConnection();
  try {
    const existing = await findActive(connection, ctx.outAuthorizationNo);
    if (existing && existing.state === STATE.TAKING_EFFECT && existing.authorization_id) {
      return {
        ok: true, alreadyEffective: true,
        out_authorization_no: ctx.outAuthorizationNo,
        state: STATE.TAKING_EFFECT,
      };
    }
    const openid = await loadWorkerOpenid(connection, workerUserId);
    if (!openid) return { ok: false, code: 'WORKER_OPENID_NOT_FOUND', status: 409 };
    const body = buildAuthorizationBody(ctx.config, {
      outAuthorizationNo: ctx.outAuthorizationNo,
      openid,
      userDisplayName: `wx_${Number(workerUserId)}`,
    });
    if (!body) return { ok: false, code: 'REQUEST_BODY_INVALID', status: 400 };

    const wx = await Transfer.callWechatAPI(ctx.config, {
      method: 'POST',
      urlPath: Transfer.URL_PATH_AUTH_CREATE,
      requestBody: body,
    });
    if (wx.status !== 200) {
      return { ok: false, code: 'WECHAT_API_ERROR', status: 502, wechatStatus: wx.status };
    }
    await upsertAuthorization(connection, {
      brandTenantId: ctx.brandTenantId,
      workerUserId,
      outAuthorizationNo: ctx.outAuthorizationNo,
      openid,
      state: wx.body.state || STATE.WAIT_USER_CONFIRM,
      sceneId: body.transfer_scene_id,
    });
    return {
      ok: true,
      out_authorization_no: ctx.outAuthorizationNo,
      state: wx.body.state || STATE.WAIT_USER_CONFIRM,
      package_info: wx.body.package_info || '',
      mch_id: ctx.config.mch_id,
      app_id: ctx.config.app_id,
    };
  } catch (e) {
    return { ok: false, code: 'AUTHORIZATION_CREATE_FAILED', status: 502, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * 确认授权：主动查微信「商户单号查询授权结果」，state=TAKING_EFFECT 且
 * authorization_id 非空才持久化。不信任回调明文字段（官方未核实字段，禁止编造）。
 */
async function confirmAuthorization(params) {
  const { workerUserId } = params || {};
  const ctx = await resolveContext(workerUserId);
  if (ctx.error) return ctx.error;
  const wx = await Transfer.callWechatAPI(ctx.config, {
    method: 'GET',
    urlPath: `${Transfer.URL_PATH_AUTH_QUERY}${ctx.outAuthorizationNo}`,
    requestBody: null,
  });
  if (wx.status === 404) {
    return { ok: false, code: 'AUTHORIZATION_NOT_FOUND', status: 404 };
  }
  if (wx.status !== 200) {
    return { ok: false, code: 'WECHAT_API_ERROR', status: 502, wechatStatus: wx.status };
  }
  const body = wx.body || {};
  const connection = await getConnection();
  try {
    const effective = body.state === STATE.TAKING_EFFECT && !!body.authorization_id;
    await upsertAuthorization(connection, {
      brandTenantId: ctx.brandTenantId,
      workerUserId,
      outAuthorizationNo: ctx.outAuthorizationNo,
      openid: body.openid || '',
      authorizationId: effective ? String(body.authorization_id) : null,
      state: body.state || STATE.WAIT_USER_CONFIRM,
      sceneId: body.transfer_scene_id,
      authorizeTime: body.authorize_time || null,
      closeReason: body.close_info && body.close_info.close_reason
        ? String(body.close_info.close_reason) : null,
    });
    if (!effective) {
      return {
        ok: false, code: 'AUTHORIZATION_NOT_EFFECTIVE', status: 409,
        state: body.state || '', out_authorization_no: ctx.outAuthorizationNo,
      };
    }
    return {
      ok: true,
      out_authorization_no: ctx.outAuthorizationNo,
      authorization_id: String(body.authorization_id),
      state: STATE.TAKING_EFFECT,
    };
  } catch (e) {
    return { ok: false, code: 'AUTHORIZATION_CONFIRM_FAILED', status: 502, message: e.message };
  } finally {
    connection.release();
  }
}

/** 本地授权状态（小程序页面展示，不调微信） */
async function getLocalAuthorization(workerUserId) {
  const ctx = await resolveContext(workerUserId);
  if (ctx.error) return ctx.error;
  const connection = await getConnection();
  try {
    const row = await findActive(connection, ctx.outAuthorizationNo);
    return {
      ok: true,
      out_authorization_no: ctx.outAuthorizationNo,
      state: row ? row.state : 'NONE',
      effective: !!(row && row.state === STATE.TAKING_EFFECT && row.authorization_id),
    };
  } catch (e) {
    return { ok: false, code: 'AUTHORIZATION_STATE_FAILED', status: 502, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * ⑪ A：按 authorization_id 反查所属品牌（商户号维度）。
 * 只用于 executeTransfer 前的品牌一致硬闸门；查不到返回 null 由调用方 fail-closed。
 */
async function findBrandByAuthorizationId(authorizationId) {
  if (!authorizationId) return null;
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT brand_tenant_id FROM payout_authorizations
       WHERE authorization_id = ? AND state = ? LIMIT 1`,
      [String(authorizationId), STATE.TAKING_EFFECT]
    );
    return rows.length ? Number(rows[0].brand_tenant_id) : null;
  } catch {
    return null;
  } finally {
    connection.release();
  }
}

module.exports = {
  AUTHORIZATION_NOTIFY_URL,
  STATE,
  resolveBrandTenantId,
  resolveOutAuthorizationNo,
  buildAuthorizationBody,
  createAuthorization,
  confirmAuthorization,
  getLocalAuthorization,
  findActiveByWorker,
  findBrandByAuthorizationId,
  writeNotifyAudit,
};
