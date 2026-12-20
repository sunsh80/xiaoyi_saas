// backend/controllers/PlatformSelfController.js
/**
 * T6.3/T6.4 派单方自助（apiKeyAuth 保护）
 * Controller 不写 SQL；归属校验在服务层用 API Key 绑定的平台编码做 fail-closed。
 */
'use strict';

const PlatformSelfService = require('../services/PlatformSelfService');

function fail(res, result) {
  return res.status(result.status || 500).json({
    success: false,
    code: result.code || 'INTERNAL_ERROR',
    message: result.message || '操作失败',
  });
}

class PlatformSelfController {
  /** GET /v1/platforms/:code */
  static async getPlatform(req, res) {
    try {
      const result = await PlatformSelfService.getPlatform(
        req.params && req.params.code, req.thirdPartyPlatform);
      if (!result.ok) return fail(res, result);
      return res.json({ success: true, data: { platform: result.platform } });
    } catch (error) {
      console.error('PlatformSelfController.getPlatform error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** PUT /v1/platforms/:code */
  static async updatePlatform(req, res) {
    try {
      const result = await PlatformSelfService.updatePlatform(
        req.params && req.params.code, req.body || {}, req.thirdPartyPlatform);
      if (!result.ok) return fail(res, result);
      return res.json({ success: true, message: '平台配置已更新', data: { platform: result.platform } });
    } catch (error) {
      console.error('PlatformSelfController.updatePlatform error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** POST /v1/platforms/:code/mch-apply */
  static async applyMchBinding(req, res) {
    try {
      const result = await PlatformSelfService.applyMchBinding(
        req.params && req.params.code, req.body || {}, req.thirdPartyPlatform);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.status(201).json({ success: true, message: '商户号绑定申请已提交，等待管理员审批', data });
    } catch (error) {
      console.error('PlatformSelfController.applyMchBinding error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** GET /v1/platforms/:code/payouts */
  static async getPayouts(req, res) {
    try {
      const result = await PlatformSelfService.getPayouts(
        req.params && req.params.code, req.thirdPartyPlatform);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, data });
    } catch (error) {
      console.error('PlatformSelfController.getPayouts error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }
}

module.exports = PlatformSelfController;
