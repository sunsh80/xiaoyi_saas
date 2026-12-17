// backend/utils/mchTransferCrypto.js
/**
 * 微信商家转账 v3 加密工具（P2-6d X1）
 *
 * 与 SaaS 侧 backend/services/providers/WechatTransferAdapter.js 的
 * createSignature / callWechatTransferAPI 同构，便于双仓对照，不引第三方 SDK。
 *
 * 三块能力：
 *   ① createSignature + buildAuthorization：RSA-SHA256 请求签名（WECHATPAY2-SHA256-RSA2048）；
 *   ② decryptCallbackResource：APIv3 回执 AEAD_AES_256_GCM 解密，支持多候选密钥试解
 *      （SaaS 990034 事故：密钥可能分布在不同字段，单密钥直解会失败）；
 *   ③ verifyIncomingHmac：SaaS→小蚁「应付/冲销」通知的对称签名校验。
 *
 * 纪律：不打印密钥、不打印 PII；任何不可验证输入一律 fail-closed（返回 false / null）。
 */
'use strict';

const crypto = require('crypto');

const FRESHNESS_SECONDS = 300;
const MAX_BODY_BYTES = 256 * 1024;

/** 微信 v3 请求签名：method\nurlPath\ntimestamp\nnonce\nbody\n */
function createSignature(privateKey, method, urlPath, timestamp, nonce, bodyStr) {
  if (!privateKey) return null;
  const message = `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${bodyStr}\n`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(message);
  sign.end();
  return sign.sign(privateKey, 'base64');
}

function buildAuthorization(params) {
  const { mchId, serialNo, nonce, timestamp, signature } = params || {};
  if (!mchId || !serialNo || !nonce || !timestamp || !signature) return null;
  return `WECHATPAY2-SHA256-RSA2048 mchid="${mchId}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${serialNo}",signature="${signature}"`;
}

/**
 * 解密微信 v3 回调 resource。
 * @param {object} resource { algorithm, ciphertext, nonce, associated_data }
 * @param {string[]} candidateKeys APIv3 密钥候选（32 字节 ASCII）
 * @returns {object|null} 解密后的明文对象；失败返回 null
 */
function decryptCallbackResource(resource, candidateKeys) {
  if (!resource || resource.algorithm !== 'AEAD_AES_256_GCM' || !resource.ciphertext) {
    return null;
  }
  const keys = (Array.isArray(candidateKeys) ? candidateKeys : [candidateKeys])
    .filter(k => typeof k === 'string' && Buffer.byteLength(k) === 32);
  if (!keys.length || !resource.nonce) return null;

  let cipherBuf;
  try {
    cipherBuf = Buffer.from(resource.ciphertext, 'base64');
  } catch {
    return null;
  }
  if (cipherBuf.length <= 16) return null;
  const tag = cipherBuf.subarray(cipherBuf.length - 16);
  const data = cipherBuf.subarray(0, cipherBuf.length - 16);
  const aad = Buffer.from(String(resource.associated_data || ''), 'utf8');

  for (const key of keys) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'utf8'), Buffer.from(resource.nonce, 'utf8'));
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(plain);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 试下一个候选密钥（SaaS 侧多商户密钥分布不一致的既有兜底口径）
    }
  }
  return null;
}

/**
 * SaaS→小蚁通知的 HMAC 校验，与 SaaS xiaoyiLoadingCompleted.verifySignature 对称：
 *   HMAC-SHA256(secret, `${timestamp}.${rawBody}`)，头部 x-timestamp / x-signature。
 */
function verifyIncomingHmac(secret, timestamp, signature, rawBody) {
  if (!secret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > FRESHNESS_SECONDS) return false;
  if (typeof rawBody !== 'string' || Buffer.byteLength(rawBody) > MAX_BODY_BYTES) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const actual = String(signature).replace(/^sha256=/, '');
  try {
    return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
  } catch {
    return false;
  }
}

function buildOutgoingHmac(secret, timestamp, rawBody) {
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

module.exports = {
  createSignature,
  buildAuthorization,
  decryptCallbackResource,
  verifyIncomingHmac,
  buildOutgoingHmac,
  FRESHNESS_SECONDS,
  MAX_BODY_BYTES,
};
