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

// 租户中间件（微信支付回调 & Webhook 豁免）
router.use((req, res, next) => {
  // req.originalUrl 包含完整路径如 /api/v1/webhook/incoming/saas
  // req.path 在 router 中是相对于挂载点的路径
  const fullPath = req.originalUrl || req.path;

  // 授权端点按 brand_tenant_id 从服务端环境取（payment-merchant-routing 红线），
  // 不依赖 x-tenant-code；授权结果通知与转账回执同理，微信服务端回调不带租户头。
  if (req.path === '/payments/wechat/notify' ||
      req.path === '/payments/wechat/transfer-notify' ||
      req.path === '/payments/wechat/authorization-notify' ||
      req.path === '/payout-authorizations' ||
      req.path === '/payout-authorizations/confirm' ||
      req.path === '/payout-authorizations/state' ||
      fullPath.includes('/webhook/incoming/')) {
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

module.exports = router;
