// backend/routes/v1.js

const express = require('express');
const router = express.Router();
const tenantMiddleware = require('../middleware/tenant');
const apiKeyAuth = require('../middleware/apiKeyAuth');
const ThirdPartyOrderController = require('../controllers/ThirdPartyOrderController');
const WechatPayController = require('../controllers/WechatPayController');
const MchTransferController = require('../controllers/MchTransferController');
const MchTransferAuthorizationController = require('../controllers/MchTransferAuthorizationController');
const WebhookIncomingController = require('../controllers/WebhookIncomingController');
const PlatformPayableController = require('../controllers/PlatformPayableController');
const PlatformSelfController = require('../controllers/PlatformSelfController');

// 租户中间件（T1.1：API Key 唯一决定租户）
//
// 三类端点豁免通用 tenantMiddleware：
//   1. 微信服务端回调（不带租户头，靠签名/回执识别业务）
//   2. 工人授权端点（按 brand_tenant_id 从服务端取，payment-merchant-routing 红线）
//   3. apiKeyAuth 保护的端点——身份由 Key 绑定的 owner_tenant_id 决定，
//      apiKeyAuth 自己挂载 req.currentTenant。若再跑 tenantMiddleware 会读请求头
//      覆盖租户，重新打开越权面（A key + B tenant 头），故必须豁免。
const API_KEY_ROUTES = new Set([
  '/orders',
  '/orders/reconciliation',
  '/payments/wechat/create',
  '/payouts/requests',
]);

function isApiKeyRoute(path) {
  if (API_KEY_ROUTES.has(path)) return true;
  // /orders/:order_no 与 /orders/:order_no/cancel
  if (/^\/orders\/[^/]+(\/cancel)?$/.test(path)) return true;
  // T6 派单方自助：身份仍由 API Key 决定，路径 code 只是展示键
  if (/^\/platforms\/[^/]+(\/mch-apply|\/payouts)?$/.test(path)) return true;
  return false;
}

router.use((req, res, next) => {
  // req.originalUrl 包含完整路径如 /api/v1/webhook/incoming/saas
  // req.path 在 router 中是相对于挂载点的路径
  const fullPath = req.originalUrl || req.path;

  // 微信服务端回调 & 授权端点 & Webhook（不依赖 x-tenant-code）
  if (req.path === '/payments/wechat/notify' ||
      req.path === '/payments/wechat/transfer-notify' ||
      req.path === '/payments/wechat/authorization-notify' ||
      req.path === '/payout-authorizations' ||
      req.path === '/payout-authorizations/confirm' ||
      req.path === '/payout-authorizations/state' ||
      fullPath.includes('/webhook/incoming/')) {
    return next();
  }

  // T1.1：apiKeyAuth 端点由 Key 决定租户，跳过通用租户中间件
  if (isApiKeyRoute(req.path)) {
    return next();
  }

  tenantMiddleware(req, res, next);
});

// ======================
// 第三方订单 API
// ======================
router.post('/orders', apiKeyAuth, ThirdPartyOrderController.create);
router.get('/orders/reconciliation', apiKeyAuth, ThirdPartyOrderController.reconciliation);
router.get('/orders/:order_no', apiKeyAuth, ThirdPartyOrderController.getByOrderNo);
router.post('/orders/:order_no/cancel', apiKeyAuth, ThirdPartyOrderController.cancelOrder);

// ======================
// T6 派单方自助（apiKeyAuth；code 必须等于 API Key 所属平台）
// ======================
router.get('/platforms/:code', apiKeyAuth, PlatformSelfController.getPlatform);
router.put('/platforms/:code', apiKeyAuth, PlatformSelfController.updatePlatform);
router.post('/platforms/:code/mch-apply', apiKeyAuth, PlatformSelfController.applyMchBinding);
router.get('/platforms/:code/payouts', apiKeyAuth, PlatformSelfController.getPayouts);

// ======================
// 微信支付
// ======================
router.post('/payments/wechat/notify', WechatPayController.notify);
router.post('/payments/wechat/create', apiKeyAuth, WechatPayController.createPayment);
// 商家转账回执必须与支付回调分开（SaaS 990038 事故口径）
router.post('/payments/wechat/transfer-notify', MchTransferController.transferNotify);
// A2 甲：免确认收款授权结果通知（只 ACK + 审计，生效以主动查单为准）
router.post('/payments/wechat/authorization-notify', MchTransferAuthorizationController.notify);
// A2 甲：小程序工人端免确认收款授权（JWT 鉴权在控制器内显式校验）
router.post('/payout-authorizations', MchTransferAuthorizationController.create);
router.post('/payout-authorizations/confirm', MchTransferAuthorizationController.confirm);
router.get('/payout-authorizations/state', MchTransferAuthorizationController.state);
// 发放演练（X1 dry_run）：apiKeyAuth 保护，不碰真钱
router.post('/payouts/requests', apiKeyAuth, MchTransferController.requestPayout);

// ======================
// Webhook 接收 API
// ======================
// Webhook 推送入口（不使用 apiKeyAuth，签名由适配器自行验证）
router.post('/webhook/incoming/:platform_code', WebhookIncomingController.receive);
// SaaS 应付/冲销通知（HMAC 对称校验，落通用发放账本，不经过状态映射适配器）
router.post('/webhook/incoming/saas/payable', MchTransferController.receivePayable);
// T4.1 第三方平台应付通知（v2 签名，品牌服务端反查，校准通道）
router.post('/webhook/incoming/:platform_code/payable', PlatformPayableController.receive);

module.exports = router;
