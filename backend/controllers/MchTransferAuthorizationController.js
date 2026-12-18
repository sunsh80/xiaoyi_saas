// backend/controllers/MchTransferAuthorizationController.js
/**
 * A2 甲：小程序侧免确认收款授权端点（2026-12-18 14:12 拍板）
 *
 * 端点：
 *   POST /api/v1/payout-authorizations          发起授权，返回 package_info/mch_id/app_id
 *   POST /api/v1/payout-authorizations/confirm  主动查微信授权结果并落库
 *   GET  /api/v1/payout-authorizations/state    本地授权状态（不调微信）
 *   POST /api/v1/payments/wechat/authorization-notify  官方必填的授权结果通知地址
 *
 * 红线：
 *   · 全局 JWT 解析（server.js:93）在无/无效 token 时仍 next()，因此本控制器
 *     必须显式校验 req.user，且只认 worker 角色；不接收前端 openid / brand_tenant_id；
 *   · 授权结果通知只 ACK + 审计留痕，不解析回调明文、不落业务状态 ——
 *     生效与否以 confirm 的官方查询接口为唯一权威源（不编造回调字段）；
 *   · 任何失败返回可判定 code，不打印密钥/PII。
 */
'use strict';

const Auth = require('../services/MchTransferAuthorizationService');

function requireWorker(req, res) {
  const user = req.user;
  if (!user || !(Number(user.userId) > 0)) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED' });
    return null;
  }
  if (user.role !== 'worker') {
    res.status(403).json({ success: false, error: 'WORKER_ONLY' });
    return null;
  }
  return Number(user.userId);
}

function reply(res, result) {
  return res.status(result.ok ? 200 : (Number(result.status) || 502)).json(result);
}

class MchTransferAuthorizationController {
  /** 发起授权：小程序拿 package 后调 wx.requestMerchantTransfer */
  static async create(req, res) {
    const workerUserId = requireWorker(req, res);
    if (!workerUserId) return;
    try {
      return reply(res, await Auth.createAuthorization({ workerUserId }));
    } catch (error) {
      console.error('MchTransferAuthorizationController.create error:', error);
      return res.status(500).json({ success: false, error: 'INTERNAL_ERROR' });
    }
  }

  /** 主动查微信授权结果，TAKING_EFFECT 才落 authorization_id */
  static async confirm(req, res) {
    const workerUserId = requireWorker(req, res);
    if (!workerUserId) return;
    try {
      return reply(res, await Auth.confirmAuthorization({ workerUserId }));
    } catch (error) {
      console.error('MchTransferAuthorizationController.confirm error:', error);
      return res.status(500).json({ success: false, error: 'INTERNAL_ERROR' });
    }
  }

  static async state(req, res) {
    const workerUserId = requireWorker(req, res);
    if (!workerUserId) return;
    try {
      return reply(res, await Auth.getLocalAuthorization(workerUserId));
    } catch (error) {
      console.error('MchTransferAuthorizationController.state error:', error);
      return res.status(500).json({ success: false, error: 'INTERNAL_ERROR' });
    }
  }

  /**
   * 授权结果通知：官方要求 authorization_notify_url 必填，但本实现不信任回调明文。
   * 只 ACK + 写 payout_audit 留痕，业务状态由 confirm 的官方查询接口推进。
   */
  static async notify(req, res) {
    try {
      const eventType = (req.body && req.body.event_type) || '';
      await Auth.writeNotifyAudit(
        'authorization.notify.received',
        `event_type=${String(eventType).slice(0, 64)} ack_only=true`
      );
      return res.status(200).json({ code: 'SUCCESS', message: 'OK' });
    } catch (error) {
      console.error('MchTransferAuthorizationController.notify error:', error);
      return res.status(500).json({ code: 'FAIL', message: '回调处理失败' });
    }
  }
}

module.exports = MchTransferAuthorizationController;
