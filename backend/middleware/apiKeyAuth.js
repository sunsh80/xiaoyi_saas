// backend/middleware/apiKeyAuth.js

const ThirdPartyPlatform = require('../models/ThirdPartyPlatform');
const Tenant = require('../models/Tenant');

/**
 * API Key 认证中间件（T1.1：API Key 唯一决定租户）
 *
 * 决策①：租户身份由 platform.owner_tenant_id 唯一决定，**不再读 x-tenant-code 请求头**。
 * 对抗式审查：请求头租户可自选 = A 平台可用 B 租户身份下单，是越权面。
 *
 * fail-closed：
 *   - 平台未迁移（owner_tenant_id 为 NULL）→ 403 PLATFORM_NOT_MIGRATED，不放行
 *   - 平台被 SUSPENDED（status=2）→ 403 PLATFORM_SUSPENDED（欠付冻结，T5.2）
 *   - 绑定租户不存在/禁用 → 403 TENANT_NOT_ACTIVE
 *
 * 挂载：req.thirdPartyPlatform / req.currentTenant / req.tenantCode
 */
async function apiKeyAuth(req, res, next) {
  try {
    const apiKey = req.headers['x-api-key'];

    if (!apiKey) {
      return res.status(401).json({
        success: false,
        message: '缺少 API Key，请在请求头中传入 X-Api-Key'
      });
    }

    const platform = await ThirdPartyPlatform.findByApiKey(apiKey);

    if (!platform) {
      return res.status(401).json({
        success: false,
        message: 'API Key 无效或平台已禁用'
      });
    }

    // 欠付冻结（status=2）：停派单权，不影响已有订单
    if (Number(platform.status) === 2) {
      return res.status(403).json({
        success: false,
        code: 'PLATFORM_SUSPENDED',
        message: '平台因欠付已被冻结，暂停派单'
      });
    }

    // 身份权威源：owner_tenant_id，忽略请求头 x-tenant-code
    if (!(Number(platform.owner_tenant_id) > 0)) {
      return res.status(403).json({
        success: false,
        code: 'PLATFORM_NOT_MIGRATED',
        message: '平台未绑定租户（owner_tenant_id 缺失），请联系管理员'
      });
    }

    const tenant = await Tenant.findById(platform.owner_tenant_id);
    if (!tenant || Number(tenant.status) !== 1) {
      return res.status(403).json({
        success: false,
        code: 'TENANT_NOT_ACTIVE',
        message: '平台绑定的租户不存在或已禁用'
      });
    }

    req.thirdPartyPlatform = platform;
    req.currentTenant = tenant;
    req.tenantCode = tenant.tenant_code;

    next();
  } catch (error) {
    console.error('apiKeyAuth error:', error);
    return res.status(500).json({
      success: false,
      message: '服务器内部错误'
    });
  }
}

module.exports = apiKeyAuth;
