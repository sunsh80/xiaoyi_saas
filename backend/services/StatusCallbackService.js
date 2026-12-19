// backend/services/StatusCallbackService.js
/**
 * T3.2 状态回调服务（小蚁 → 派单方）
 *
 * 事件：order.assigned / order.in_progress / order.completed / order.cancelled
 * 流程：状态变更 → enqueue 落 order_callbacks(pending) → 立即投递一次
 *      失败留 pending + next_retry_at，由 T3.3 扫描器重投（同一张表即队列）
 *
 * 纪律：
 *   - 签名用 webhookSign v2（${timestamp}.${eventId}.${rawBody}），不复用 CallbackService 旧算法
 *   - secret 从平台配置取（按 source_platform_code），绝不落库进 payload
 *   - fire-and-forget：回调失败不影响工人操作主流程
 *   - callback_url 优先订单级，其次平台默认；无 URL 则不入队（记日志）
 */
'use strict';

const crypto = require('crypto');
const axios = require('axios');
const OrderCallback = require('../models/OrderCallback');
const ThirdPartyPlatform = require('../models/ThirdPartyPlatform');
const Sign = require('../utils/webhookSign');

const RETRY_DELAYS_MS = [1000, 2000, 4000];
const MAX_RETRY = 3;

/**
 * 入队并立即投递一次。
 * @param {object} order - Order 实例（需 order_no / source_platform_code / callback_url）
 * @param {string} eventType - order.assigned / order.in_progress / order.completed / order.cancelled
 * @param {object} extra - 附加业务字段
 */
async function enqueue(order, eventType, extra = {}, httpClient = axios) {
  try {
    if (!order || order.source !== 'third_party') return { ok: false, reason: 'NOT_THIRD_PARTY' };
    const platformCode = order.source_platform_code;
    if (!platformCode) return { ok: false, reason: 'NO_SOURCE_PLATFORM' };

    const platform = await ThirdPartyPlatform.findByCode(platformCode);
    if (!platform || Number(platform.status) !== 1) return { ok: false, reason: 'PLATFORM_NOT_ACTIVE' };

    const callbackUrl = order.callback_url || platform.callback_url;
    if (!callbackUrl) return { ok: false, reason: 'NO_CALLBACK_URL' };

    const eventId = `${order.order_no}_${eventType}_${Date.now()}`;
    const payload = {
      event_type: eventType,
      order_no: order.order_no,
      third_party_order_no: order.third_party_order_no || null,
      source_platform_code: platformCode,
      ...extra,
    };

    const callbackId = await OrderCallback.create({
      order_id: order.id,
      callback_url: callbackUrl,
      event_type: eventType,
      payload: { ...payload, _eventId: eventId, _platformCode: platformCode },
      status: 'pending',
    });

    // 立即投递一次（fire-and-forget 语义由调用方控制，这里 await 便于测试）
    return await deliver(callbackId, httpClient);
  } catch (err) {
    console.error('StatusCallbackService.enqueue error:', err.message);
    return { ok: false, reason: 'INTERNAL_ERROR', message: err.message };
  }
}

/**
 * 投递一条回调（入队首投 + 扫描器重投共用）。
 * secret 从平台配置现取，不落库进 payload。
 */
async function deliver(callbackId, httpClient = axios) {
  try {
    const rows = await OrderCallback.findById(callbackId);
    const cb = rows;
    if (!cb || cb.status === 'success') return { ok: true, duplicate: true };

    const stored = typeof cb.payload === 'string' ? JSON.parse(cb.payload) : cb.payload;
    const { _eventId, _platformCode, ...payload } = stored;
    const platform = await ThirdPartyPlatform.findByCode(_platformCode);
    if (!platform || !platform.api_secret) {
      return { ok: false, code: 'SECRET_UNAVAILABLE' };
    }

    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = Sign.sign(platform.api_secret, timestamp, _eventId, rawBody);

    const response = await httpClient.post(cb.callback_url, payload, {
      headers: {
        'Content-Type': 'application/json',
        'X-Timestamp': timestamp,
        'X-Event-ID': _eventId,
        'X-Signature': signature,
      },
      timeout: 10000,
      validateStatus: () => true,
    });

    const ok = response.status >= 200 && response.status < 300;
    if (ok) {
      await OrderCallback.update(callbackId, {
        status: 'success', response_code: response.status,
        response_body: JSON.stringify(response.data || {}).substring(0, 2000),
      });
      return { ok: true, status: response.status };
    }

    const retryCount = Number(cb.retry_count || 0) + 1;
    const dead = retryCount >= MAX_RETRY;
    const update = {
      response_code: response.status,
      response_body: JSON.stringify(response.data || {}).substring(0, 2000),
      retry_count: retryCount,
      status: dead ? 'failed' : 'pending',
      next_retry_at: dead ? null : new Date(Date.now() + RETRY_DELAYS_MS[Math.min(retryCount - 1, RETRY_DELAYS_MS.length - 1)]),
    };
    await OrderCallback.update(callbackId, update);
    return { ok: false, status: response.status, dead };
  } catch (err) {
    console.error('StatusCallbackService.deliver error:', err.message);
    return { ok: false, code: 'DELIVER_ERROR', message: err.message };
  }
}

module.exports = { enqueue, deliver, MAX_RETRY, RETRY_DELAYS_MS };
