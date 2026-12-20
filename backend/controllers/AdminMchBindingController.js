// backend/controllers/AdminMchBindingController.js
/**
 * T6.3 商户号绑定审批（管理端）
 * 人工动作，系统不自动放行；审批通过强制 dry_run=1（T4 遗留）。
 */
'use strict';

const PlatformSelfService = require('../services/PlatformSelfService');
const { requireAdmin } = require('../utils/adminRole');

function fail(res, result) {
  return res.status(result.status || 500).json({
    success: false,
    code: result.code || 'INTERNAL_ERROR',
    message: result.message || '操作失败',
  });
}

class AdminMchBindingController {
  /** GET /api/admin/mch-bindings */
  static async list(req, res) {
    try {
      if (!requireAdmin(req, res)) return;
      const result = await PlatformSelfService.listBindings(req.query && req.query.status);
      if (!result.ok) return fail(res, result);
      return res.json({ success: true, data: result.items });
    } catch (error) {
      console.error('AdminMchBindingController.list error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** PUT /api/admin/mch-bindings/:id/approve */
  static async approve(req, res) {
    try {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const result = await PlatformSelfService.approveBinding(req.params && req.params.id, admin.userId);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, message: '审批通过（dry_run=1，真实出金需管理员单独打开）', data });
    } catch (error) {
      console.error('AdminMchBindingController.approve error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** PUT /api/admin/mch-bindings/:id/reject */
  static async reject(req, res) {
    try {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const result = await PlatformSelfService.rejectBinding(
        req.params && req.params.id, req.body && req.body.reason, admin.userId);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, message: '已驳回', data });
    } catch (error) {
      console.error('AdminMchBindingController.reject error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }
}

module.exports = AdminMchBindingController;
