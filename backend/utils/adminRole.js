// backend/utils/adminRole.js
/**
 * 管理端 JWT 角色校验（T5/T6 共用，避免两处角色白名单漂移）。
 * 违约方（worker / tenant_user）不能自助解封、审批代付或审批商户号。
 */
'use strict';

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

module.exports = { requireAdmin, PRIVILEGED_ROLES };
