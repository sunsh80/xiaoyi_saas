// backend/controllers/AdminAuthController.js
/**
 * 总后台管理员认证（T5 存量 admin 角色校验前置）。
 *
 * 背景：admin/login.html 原先写死 mock_admin_token_for_demo，JWT 中间件解析失败
 * 导致 req.user 为空，存量 /api/admin/* 端点无从校验角色。本控制器提供真实登录，
 * 与 utils/adminRole.js 共用同一份 PRIVILEGED_ROLES 白名单，避免两处漂移。
 *
 * 纪律：Controller 不直接拼 SQL 字符串拼接参数（一律占位符）、必须 try/catch、
 * 错误日志 `AdminAuthController.xxx error:`，密码不落库不进日志。
 */
'use strict';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { getTenantConnection } = require('../middleware/tenant');
const { PRIVILEGED_ROLES } = require('../utils/adminRole');

class AdminAuthController {
  /** POST /api/auth/admin/login —— 系统级登录，不带 x-tenant-code */
  static async login(req, res) {
    try {
      const { username, password } = req.body || {};
      if (!username || !password) {
        return res.status(400).json({ success: false, message: '用户名和密码不能为空' });
      }

      const [rows] = await getTenantConnection('global').execute(
        `SELECT id, username, password_hash, real_name, role, status
         FROM admin_users WHERE username = ? LIMIT 1`,
        [String(username)]
      );
      const user = rows && rows[0];
      // 用户不存在与密码错误返回同一句话，避免账号枚举
      if (!user) {
        return res.status(401).json({ success: false, message: '用户名或密码错误' });
      }

      const isValidPassword = await bcrypt.compare(String(password), user.password_hash);
      if (!isValidPassword) {
        return res.status(401).json({ success: false, message: '用户名或密码错误' });
      }
      if (Number(user.status) !== 1) {
        return res.status(401).json({ success: false, message: '账户已被禁用' });
      }

      const role = String(user.role || '');
      if (!PRIVILEGED_ROLES.has(role)) {
        return res.status(403).json({
          success: false,
          code: 'ADMIN_ROLE_REQUIRED',
          message: '权限不足：该角色不能登录总后台',
        });
      }

      const secret = process.env.JWT_SECRET;
      if (!secret) {
        return res.status(500).json({ success: false, message: '服务器配置错误' });
      }

      const token = jwt.sign(
        { userId: Number(user.id), username: user.username, role, isAdmin: true },
        secret,
        { expiresIn: '24h' }
      );

      // last_login_at 只做审计，失败不影响登录成功
      try {
        await getTenantConnection('global').execute(
          'UPDATE admin_users SET last_login_at = NOW() WHERE id = ?',
          [user.id]
        );
      } catch (auditErr) {
        console.error('AdminAuthController.login last_login_at error:', auditErr.message);
      }

      return res.json({
        success: true,
        message: '登录成功',
        data: {
          token,
          user: {
            id: Number(user.id),
            username: user.username,
            real_name: user.real_name || null,
            role,
          },
        },
      });
    } catch (error) {
      console.error('AdminAuthController.login error:', error.message);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  /** GET /api/auth/admin/me —— 供总后台校验本地 token 是否仍有效 */
  static async me(req, res) {
    try {
      const user = req.user;
      if (!user || user.isAdmin !== true || !(Number(user.userId) > 0)) {
        return res.status(401).json({ success: false, message: '未登录或会话无效' });
      }
      return res.json({
        success: true,
        data: {
          userId: Number(user.userId),
          username: user.username,
          role: String(user.role || ''),
        },
      });
    } catch (error) {
      console.error('AdminAuthController.me error:', error.message);
      return res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }
}

module.exports = AdminAuthController;
