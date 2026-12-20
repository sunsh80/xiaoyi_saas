// backend/controllers/AdminPayoutRiskController.js
/**
 * T5 欠付风控与工人救济（管理端）
 *
 * 纪律：Controller 不写 SQL、必须 try/catch、错误日志 `AdminPayoutRiskController.xxx error:`。
 * 鉴权：管理端 JWT。冻结/解封/兜底属于高权限动作，显式校验角色，
 *       违约方（worker / tenant_user）不能自助解封或自助审批代付。
 */
'use strict';

const PayoutRiskService = require('../services/PayoutRiskService');

const PRIVILEGED_ROLES = new Set(['tenant_admin', 'admin', 'super_admin', 'platform_admin']);

function requireAdmin(req, res) {
  const user = req.user;
  if (!user || !(Number(user.userId) > 0)) {
    res.status(401).json({ success: false, message: '未登录或会话无效' });
    return null;
  }
  if (!PRIVILEGED_ROLES.has(String(user.role || ''))) {
    res.status(403).json({ success: false, code: 'ADMIN_ROLE_REQUIRED', message: '权限不足' });
    return null;
  }
  return user;
}

function fail(res, result) {
  return res.status(result.status || 500).json({
    success: false,
    code: result.code || 'INTERNAL_ERROR',
    message: result.message || '操作失败',
  });
}

class AdminPayoutRiskController {
  /** T5.1 GET /api/admin/payout/risks */
  static async getRisks(req, res) {
    try {
      if (!requireAdmin(req, res)) return;
      const result = await PayoutRiskService.getRiskView(req.query && req.query.platform_code);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, data });
    } catch (error) {
      console.error('AdminPayoutRiskController.getRisks error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** T5.2 POST /api/admin/payout/risks/scan */
  static async scan(req, res) {
    try {
      if (!requireAdmin(req, res)) return;
      const result = await PayoutRiskService.scanAndSuspend();
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, message: `扫描 ${data.scanned} 个平台，冻结 ${data.suspended.length} 个`, data });
    } catch (error) {
      console.error('AdminPayoutRiskController.scan error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** T5.2 PUT /api/admin/payout/risks/:platform_code/unsuspend */
  static async unsuspend(req, res) {
    try {
      if (!requireAdmin(req, res)) return;
      const result = await PayoutRiskService.unsuspend(req.params && req.params.platform_code);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, message: '平台已解封', data });
    } catch (error) {
      console.error('AdminPayoutRiskController.unsuspend error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** T5.4 POST /api/admin/payout/risks/:platform_code/notify-overdue */
  static async notifyOverdue(req, res) {
    try {
      if (!requireAdmin(req, res)) return;
      const result = await PayoutRiskService.sendOverdueNotice(
        req.params && req.params.platform_code,
        req.body && req.body.note
      );
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, message: '逾期催缴通知已入队投递', data });
    } catch (error) {
      console.error('AdminPayoutRiskController.notifyOverdue error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** T5.5 POST /api/admin/payout/risks/rescue */
  static async approveRescue(req, res) {
    try {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const result = await PayoutRiskService.approveRescue(req.body || {}, admin.userId);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.status(201).json({ success: true, message: '兜底代付已审批，追偿台账 open', data });
    } catch (error) {
      console.error('AdminPayoutRiskController.approveRescue error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** T5.5 PUT /api/admin/payout/risks/rescue/:claim_id/paid */
  static async confirmRescuePaid(req, res) {
    try {
      if (!requireAdmin(req, res)) return;
      const result = await PayoutRiskService.confirmRescuePaid(req.params && req.params.claim_id);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, message: '兜底代付已关账，追偿仍为 open', data });
    } catch (error) {
      console.error('AdminPayoutRiskController.confirmRescuePaid error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** T5.5 PUT /api/admin/payout/risks/claims/:claim_id/recovered */
  static async confirmClaimRecovered(req, res) {
    try {
      if (!requireAdmin(req, res)) return;
      const result = await PayoutRiskService.confirmClaimRecovered(req.params && req.params.claim_id);
      if (!result.ok) return fail(res, result);
      const { ok, ...data } = result;
      return res.json({ success: true, message: '追偿回款已确认', data });
    } catch (error) {
      console.error('AdminPayoutRiskController.confirmClaimRecovered error:', error);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }
}

module.exports = AdminPayoutRiskController;
