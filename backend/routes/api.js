// backend/routes/api.js

const express = require('express');
const router = express.Router();

// 引入中间件
const tenantMiddleware = require('../middleware/tenant');

// 引入控制器（必须在使用前 require）
const AuthController = require('../controllers/AuthController');
const AdminAuthController = require('../controllers/AdminAuthController');
const OrderController = require('../controllers/OrderController');
const FinanceController = require('../controllers/FinanceController');
const ReferralController = require('../controllers/ReferralController');
const MapController = require('../controllers/MapController');
const EvidenceController = require('../controllers/EvidenceController');

// 在 api.js 文件顶部 require 之后，路由定义之前
console.log('[DEBUG] AuthController:', AuthController);
console.log('[DEBUG] AuthController.login:', typeof AuthController.login);
console.log('[DEBUG] OrderController.create:', typeof OrderController.create);
console.log('[DEBUG] OrderController.getById:', typeof OrderController.getById);
console.log('[DEBUG] OrderController.list:', typeof OrderController.list);
console.log('[DEBUG] OrderController.assignOrder:', typeof OrderController.assignOrder);
// ... 其他方法

// 应用租户中间件到所有路由（除支付回调和 admin 路由外）
// 注意：admin 路由有自己独立的认证体系，不需要租户验证
router.use((req, res, next) => {
  // 跳过 /admin 路由
  if (req.path.startsWith('/admin/')) {
    return next();
  }
  // 跳过支付回调
  if (req.path === '/payments/callback') {
    return next();
  }
  // T1.1/T6 红线：/v1 全部交给 v1.js 自己的租户策略处理。
  // 该层若按 x-tenant-code 预置租户连接，调用方就能用请求头覆盖
  // apiKeyAuth 由 API Key 绑定的 owner_tenant_id 身份（A key + B 头越权），
  // 且 T6 派单方自助端点只带 X-Api-Key 会被误判 400。
  // v1.js 内已有豁免白名单 + 其余显式 tenantMiddleware，不重复判定。
  if (req.path.startsWith('/v1/')) {
    return next();
  }
  // T5 收口：总后台登录是系统级认证（查 admin_users，跨租户），
  // 不带 x-tenant-code。显式豁免，不依赖 tenantMiddleware 内部对 /auth 的跳过实现。
  // T6 生产验收（2026-12-20）：认证/注册类端点一律不带租户上下文。tenantMiddleware
  // 内部按 req.originalUrl.startsWith('/auth/') 跳过，但所有路由统一挂在 /api 下，
  // originalUrl 实际是 /api/auth/...，该判断永远不命中 → 公开派单方入驻被打成
  // 400「Missing x-tenant-code header or invalid context」。在此按 router 相对路径豁免。
  if (req.path.startsWith('/auth/')) {
    return next();
  }
  tenantMiddleware(req, res, next);
});

// ======================
// 认证相关 API
// ======================
router.post('/auth/register', AuthController.register);
router.post('/auth/login', AuthController.login);
router.get('/auth/me', AuthController.getCurrentUser);
router.put('/auth/change-password', AuthController.changePassword);

// 总后台管理员认证（系统级，不走租户中间件；签发的 JWT 供 /api/admin/* 使用）
router.post('/auth/admin/login', AdminAuthController.login);
router.get('/auth/admin/me', AdminAuthController.me);

// ======================
// 订单管理 API
// ======================
router.post('/orders', OrderController.create);
router.get('/orders/:id', OrderController.getById);
router.get('/orders', OrderController.list);
router.put('/orders/:id/assign', OrderController.assignOrder);
router.put('/orders/:id/claim', OrderController.claimOrder);
router.put('/orders/:id/start', OrderController.startOrder);
router.put('/orders/:id/complete', OrderController.completeOrder);
router.put('/orders/:id/cancel', OrderController.cancelOrder);
router.put('/orders/:id', OrderController.updateOrder);

// ======================
// 装卸凭证 API（T10/T11）
// ======================
// 上传走工人 JWT（tenantMiddleware）；读取靠签名 URL，tenant.js 只豁免 GET /v1/evidence/*
router.post('/v1/evidence/upload', EvidenceController.upload);
router.get('/v1/evidence/:token', EvidenceController.serve);

// ======================
// 地图服务 API
// ======================
router.get('/map/search-address', MapController.searchAddress);
router.post('/map/geocode', MapController.geocode);
router.post('/map/reverse-geocode', MapController.reverseGeocode);
router.post('/map/calculate-distance', MapController.calculateDistance);

// 工人位置服务
router.get('/workers/:workerId/location', MapController.getWorkerLocation);
router.put('/workers/location', MapController.updateWorkerLocation);

// 订单轨迹服务
router.get('/orders/:orderId/track', MapController.getOrderTrack);

// ======================
// 财务管理 API
// ======================
router.get('/finance/account', FinanceController.getAccount);
// T5.3 工人救济①可查（JWT 鉴权，只列自己名下 payable）
router.get('/finance/payable', FinanceController.getPayable);
router.post('/finance/withdrawals', FinanceController.requestWithdrawal);
router.get('/finance/withdrawals', FinanceController.getWithdrawalHistory);
router.get('/finance/payments', FinanceController.getPaymentHistory);

// ======================
// 推荐系统 API
// ======================
router.get('/referral/campaigns', ReferralController.getActiveCampaigns);
router.get('/referral/campaigns/:id', ReferralController.getCampaignDetails);
router.get('/referral/stats', ReferralController.getReferralStats);
router.get('/referral/rewards', ReferralController.getRewardHistory);
router.get('/referral/total-rewards', ReferralController.getTotalRewards);
router.post('/referral/generate-link', ReferralController.generateReferralLink);
router.post('/referral/confirm', ReferralController.confirmReferral);

// ======================
// 支付回调（绕过租户中间件）
// ======================
// 注意：此路由必须在 router.use(tenantMiddleware) 之后单独定义，
// 因为它不需要租户上下文（由第三方支付平台调用）
router.post('/payments/callback', FinanceController.paymentCallback);

module.exports = router;