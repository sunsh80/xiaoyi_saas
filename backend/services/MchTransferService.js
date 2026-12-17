// backend/services/MchTransferService.js
/**
 * 小蚁侧微信商家转账服务（P2-6d X1，dry_run 不碰真钱）
 *
 * 与 SaaS backend/services/providers/WechatTransferAdapter.js 同构移植：
 *   RSA-SHA256 请求签名 + https 直连 POST /v3/fund-app/mch-transfer/transfer-bills。
 * 差异（本侧职责）：
 *   · 不含 allocation_records / 同主体 / 车组收款人等 SaaS 清分耦合；
 *   · 按 brand_tenant_id 从 wechat_mch_transfer_config 路由商户号（payment-merchant-routing 红线）；
 *   · out_bill_no 由账本按 point_key 生成，SYSTEM_ERROR 重试不换号；
 *   · receiver 二选一：authorization_id（免确认，推荐）或 openid（用户确认收款）；
 *   · 默认 dry_run；真实出金需 config.dry_run=0 且 XIAOYI_PAYOUT_REAL=true（双开关，误开仍 501）。
 *
 * 证书自持：私钥文件与 APIv3 密钥在小蚁侧部署环境，配置表只存路径与环境变量引用名。
 * 纪律：密钥不打印、不进日志；任何配置缺失/脏值 fail-closed。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { getTenantConnection } = require('../middleware/tenant');
const {
  createSignature,
  buildAuthorization,
} = require('../utils/mchTransferCrypto');

const URL_PATH = '/v3/fund-app/mch-transfer/transfer-bills';
const TRANSFER_SCENE_REPORT_INFOS = [
  { info_type: '采购商品名称', info_content: '装卸搬运服务' },
];

/** 元转分，禁止浮点误差累积；非正数返回 null */
function toCents(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

/** out_bill_no 按点幂等：XYPAY + biz_type + biz_ref + point_key 的稳定哈希（键不含 PII） */
function resolveOutBillNo(params) {
  const { bizType, bizRef, pointKey } = params || {};
  if (!bizType || !bizRef || !pointKey) return null;
  const digest = crypto
    .createHash('sha256')
    .update(`${bizType}:${bizRef}:${pointKey}`)
    .digest('hex')
    .slice(0, 16)
    .toUpperCase();
  return `XYPAY${digest}`;
}

/**
 * 组装微信转账请求体。receiver 二选一，不能同时给（避免歧义收款人）。
 * @returns {object|null}
 */
function buildRequestBody(config, params) {
  if (!config || !params) return null;
  const { outBillNo, amountCents, receiver, remark, notifyUrl } = params;
  const sceneId = config.transfer_scene_id || '1009';
  const body = {
    appid: config.app_id,
    out_bill_no: outBillNo,
    transfer_scene_id: sceneId,
    transfer_amount: amountCents,
    transfer_remark: String(remark || '装卸搬运费').slice(0, 32),
    transfer_scene_report_infos: TRANSFER_SCENE_REPORT_INFOS,
    // 转账回执地址必须与支付回调分开（SaaS 990038 事故：回执打到支付回调，状态永不推进）
    notify_url: notifyUrl || config.transfer_notify_url || '',
  };
  if (!body.appid || !body.out_bill_no || !(body.transfer_amount > 0) || !body.notify_url) {
    return null;
  }
  if (receiver && receiver.type === 'authorization_id' && receiver.ref) {
    body.authorization_id = receiver.ref;
  } else if (receiver && receiver.type === 'openid' && receiver.ref) {
    body.openid = receiver.ref;
  } else {
    return null;
  }
  return body;
}

/** 读取按品牌路由的商户配置；不做任何网络调用 */
async function loadConfig(brandTenantId) {
  const pool = getTenantConnection('global');
  const connection = await pool.getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT brand_tenant_id, mch_id, app_id, serial_no, key_path, api_v3_key_ref,
              transfer_scene_id, transfer_notify_url, payout_channel, dry_run, status
       FROM wechat_mch_transfer_config
       WHERE brand_tenant_id = ? AND status = 1 LIMIT 1`,
      [brandTenantId]
    );
    if (!rows.length) return null;
    const row = rows[0];

    let privateKey = null;
    try {
      privateKey = fs.readFileSync(path.resolve(row.key_path), 'utf8');
    } catch {
      privateKey = null;
    }
    // APIv3 密钥只从环境变量取（配置表存的是引用名，不落密钥值）
    const apiV3Key = process.env[String(row.api_v3_key_ref || 'WECHAT_API_V3_KEY')] || null;
    return {
      ...row,
      privateKey,
      apiV3Key,
      ready: !!(privateKey && apiV3Key && row.serial_no && row.mch_id && row.app_id),
    };
  } finally {
    connection.release();
  }
}

function callWechatTransferAPI(config, requestBody) {
  return new Promise((resolve, reject) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomBytes(16).toString('hex');
    const bodyStr = JSON.stringify(requestBody);
    const signature = createSignature(config.privateKey, 'POST', URL_PATH, timestamp, nonce, bodyStr);
    const authorization = buildAuthorization({
      mchId: config.mch_id,
      serialNo: config.serial_no,
      nonce,
      timestamp,
      signature,
    });
    if (!authorization) {
      reject(new Error('MCH_CONFIG_INCOMPLETE'));
      return;
    }
    const options = {
      hostname: 'api.mch.weixin.qq.com',
      port: 443,
      path: URL_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'XiaoYiBanYun/1.0',
        Authorization: authorization,
        'Wechatpay-Serial': config.serial_no,
      },
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} });
        } catch (e) {
          reject(new Error(`微信 API 响应解析失败: ${e.message}`));
        }
      });
    });
    req.on('error', e => reject(new Error(`微信 API 请求失败: ${e.message}`)));
    req.setTimeout(10000, () => req.destroy(new Error('微信 API 请求超时')));
    req.write(bodyStr);
    req.end();
  });
}

/**
 * 执行商家转账。X1 边界：默认 dry_run，只做配置/参数校验并回放请求体，不调用微信。
 * 真实出金需同时满足 config.dry_run=0 与 XIAOYI_PAYOUT_REAL=true，否则返回 501 语义错误。
 */
async function executeTransfer(params) {
  const { brandTenantId, outBillNo, amountCents, receiver, remark } = params || {};
  if (!(Number(amountCents) > 0)) {
    return { ok: false, code: 'INVALID_AMOUNT', status: 400 };
  }
  let config;
  try {
    config = await loadConfig(brandTenantId);
  } catch (e) {
    return { ok: false, code: 'CONFIG_UNAVAILABLE', status: 503, message: e.message };
  }
  if (!config || config.payout_channel !== 'xiaoyi') {
    return { ok: false, code: 'MCH_CONFIG_MISSING_OR_CHANNEL_MISMATCH', status: 403 };
  }
  const requestBody = buildRequestBody(config, { outBillNo, amountCents, receiver, remark });
  if (!requestBody) {
    return { ok: false, code: 'REQUEST_BODY_INVALID', status: 400 };
  }
  const realEnabled = Number(config.dry_run) === 0 && process.env.XIAOYI_PAYOUT_REAL === 'true';
  if (!realEnabled) {
    return {
      ok: true,
      dry_run: true,
      requestBody,
      out_bill_no: outBillNo,
      message: 'dry_run：只校验并回放请求体，未调用微信',
    };
  }
  if (!config.ready) {
    return { ok: false, code: 'MCH_CREDENTIAL_NOT_READY', status: 501 };
  }
  try {
    const wxResponse = await callWechatTransferAPI(config, requestBody);
    if (wxResponse.status !== 200) {
      return {
        ok: false,
        code: 'WECHAT_API_ERROR',
        status: 502,
        wechatStatus: wxResponse.status,
        wechatCode: wxResponse.body && wxResponse.body.code,
      };
    }
    return {
      ok: true,
      dry_run: false,
      out_bill_no: wxResponse.body.out_bill_no || outBillNo,
      transfer_bill_no: wxResponse.body.transfer_bill_no || '',
      package_info: wxResponse.body.package_info || '',
      state: wxResponse.body.state || '',
    };
  } catch (e) {
    return { ok: false, code: 'WECHAT_CALL_FAILED', status: 502, message: e.message };
  }
}

module.exports = {
  toCents,
  resolveOutBillNo,
  buildRequestBody,
  loadConfig,
  executeTransfer,
  TRANSFER_SCENE_REPORT_INFOS,
  URL_PATH,
};
