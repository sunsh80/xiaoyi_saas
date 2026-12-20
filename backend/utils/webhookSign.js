// backend/utils/webhookSign.js
/**
 * T3.1 统一 Webhook 签名 v2（出入站共用）
 *
 * 签名串：`${timestamp}.${eventId}.${rawBody}`
 * 签名值：`sha256=<hex>`（保留现网 hex 格式，不切 base64/whsec_）
 * Header：X-Timestamp / X-Event-ID / X-Signature
 * 密钥轮换：接收端同时配置 secret + secretNext，任一验证通过；发送端切换期间用新密钥签。
 *
 * 设计来源：standard-webhooks/standard-webhooks 的 Webhook.verify（Apache-2.0，2026-12-04 活跃）。
 * 借鉴机制（不搬代码、不引依赖）：
 *   ① message id 进签名——防重放且重复投递幂等；
 *   ② 时间戳双向容差 300s——太旧和太新都拒（标准库也是双向）；
 *   ③ 原始 body 字节级签名——不重新序列化（Express 需 rawBody，server.js:85 已存）；
 *   ④ 双密钥候选——secret + secretNext 支持密钥轮换窗口（标准库是多签名头，这里简化为双密钥）。
 * 未采纳：base64/whsec_/space-delimited 多签格式——存量双方在跑 hex，切换会打断资金链。
 */
'use strict';

const crypto = require('crypto');

const TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 256 * 1024;
const PREFIX = 'sha256=';

/**
 * 生成签名。
 * @param {string} secret - 平台 api_secret
 * @param {string|number} timestamp - 秒级 Unix 时间戳
 * @param {string} eventId - 事件幂等键
 * @param {string} rawBody - 原始请求体字符串（不可重新序列化）
 * @returns {string} `sha256=<hex>`
 */
function sign(secret, timestamp, eventId, rawBody) {
  if (!secret) throw new Error('MISSING_SECRET');
  const signed = `${timestamp}.${eventId}.${rawBody}`;
  return PREFIX + crypto.createHmac('sha256', secret).update(signed).digest('hex');
}

/**
 * 校验签名（常量时间比较 + 双向时间戳容差 + 原始 body 长度上限）。
 * @param {object} opts { secret, secretNext, timestamp, eventId, rawBody, signature }
 * @returns {{ ok: boolean, code?: string }} code 用于调用方区分拒绝原因
 */
function verify(opts) {
  const { secret, secretNext, timestamp, eventId, rawBody, signature } = opts || {};
  if (!secret || !timestamp || !eventId || !signature || rawBody === undefined) {
    return { ok: false, code: 'MISSING_FIELDS' };
  }
  if (Buffer.byteLength(String(rawBody), 'utf8') > MAX_BODY_BYTES) {
    return { ok: false, code: 'BODY_TOO_LARGE' };
  }

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, code: 'INVALID_TIMESTAMP' };
  const now = Math.floor(Date.now() / 1000);
  const delta = Math.abs(now - ts);
  if (delta > TOLERANCE_SECONDS) {
    return { ok: false, code: delta > 0 && ts > now ? 'TIMESTAMP_TOO_NEW' : 'TIMESTAMP_TOO_OLD' };
  }

  const actual = Buffer.from(String(signature).replace(/^sha256=/, ''));
  const secrets = [secret, secretNext].filter(Boolean);
  for (const key of secrets) {
    const expected = Buffer.from(sign(key, ts, eventId, rawBody).slice(PREFIX.length));
    if (actual.length === expected.length && crypto.timingSafeEqual(actual, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, code: 'SIGNATURE_MISMATCH' };
}

/**
 * 从 Express req 提取签名 headers（兼容 c.request 形状，对齐现网 webhook handler）。
 */
function headersFrom(req) {
  const h = (req && req.headers) || {};
  return {
    timestamp: h['x-timestamp'],
    eventId: h['x-event-id'],
    signature: h['x-signature'],
  };
}

/**
 * 发送端 v2 切换开关（发布顺序红线第 ② 步）。
 * 接收端已上双验签后才置 XIAOYI_WEBHOOK_SIGN_V2=1，让 SaaS 旧链路也用
 * `${timestamp}.${eventId}.${rawBody}` 签发；默认 0 保持 legacy 双轨，绝不抢跑。
 */
function useV2(env = process.env) {
  return String(env.XIAOYI_WEBHOOK_SIGN_V2 || '') === '1';
}

module.exports = { sign, verify, headersFrom, useV2, TOLERANCE_SECONDS, MAX_BODY_BYTES };
