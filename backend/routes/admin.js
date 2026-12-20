const express = require('express');
const router = express.Router();
const AdminFinanceController = require('../controllers/AdminFinanceController');
const AdminReferralController = require('../controllers/AdminReferralController');
const AdminReportController = require('../controllers/AdminReportController');
const AdminTenantController = require('../controllers/AdminTenantController');
const AdminPayoutRiskController = require('../controllers/AdminPayoutRiskController');
const AdminMchBindingController = require('../controllers/AdminMchBindingController');
const { requireAdmin } = require('../utils/adminRole');

// T5 收口：总后台 40 个存量端点统一角色校验。
// 此前 admin/login.html 写死 mock_admin_token_for_demo → JWT 解析失败 → req.user 为空，
// 一旦加校验会把现网后台全部打成 401；现已接 /api/auth/admin/login 真实签发 JWT。
// utils/adminRole.js 是唯一角色白名单来源，新增 Controller 内的显式校验保持幂等。
router.use((req, res, next) => {
  // 本 router 挂在 app.use('/api', adminRoutes)，会先于 app.use('/api/v1', v1Routes)
  // 收到 /api/v1/* 请求。v1 是第三方 API Key 体系（apiKeyAuth），不走管理端 JWT，
  // 若被 requireAdmin 全局拦下会全部 401「未登录或会话无效」→ 派单/自助/回调断链。
  // 与 api.js 的 /v1/ 豁免口径保持一致。
  if (req.path.startsWith('/v1/')) return next();
  // T6 生产验收：公开认证/注册端点（含 /auth/tenant-register 派单方入驻）也会经过
  // 本 router（挂在 /api 且先于 tenantRoutes），不能被管理端 JWT 全局守卫拦成 401。
  // 本 router 只承载 40 个 /admin/* 端点，其余前缀一律放行给后续路由。
  if (req.path.startsWith('/auth/')) return next();
  if (!requireAdmin(req, res)) return;
  next();
});

// 租户管理路由
router.get('/admin/tenants', AdminTenantController.getTenantList);
router.get('/admin/tenants/pending', AdminTenantController.getPendingTenants);
router.get('/admin/tenants/:id', AdminTenantController.getTenantDetail);
router.put('/admin/tenants/:id/approve', AdminTenantController.approveTenant);
router.put('/admin/tenants/:id/reject', AdminTenantController.rejectTenant);
router.put('/admin/tenants/:id', AdminTenantController.updateTenant);
router.delete('/admin/tenants/:id', AdminTenantController.deleteTenant);
router.put('/admin/tenants/:id/toggle-status', AdminTenantController.toggleTenantStatus);

// T5 欠付风控与工人救济（管理端专用，controller 内显式校验管理员角色）
router.get('/admin/payout/risks', AdminPayoutRiskController.getRisks);
router.post('/admin/payout/risks/scan', AdminPayoutRiskController.scan);
router.post('/admin/payout/risks/:platform_code/notify-overdue', AdminPayoutRiskController.notifyOverdue);
router.put('/admin/payout/risks/:platform_code/unsuspend', AdminPayoutRiskController.unsuspend);
router.post('/admin/payout/risks/rescue', AdminPayoutRiskController.approveRescue);
router.put('/admin/payout/risks/rescue/:claim_id/paid', AdminPayoutRiskController.confirmRescuePaid);
router.put('/admin/payout/risks/claims/:claim_id/recovered', AdminPayoutRiskController.confirmClaimRecovered);

// T6.3 商户号绑定审批（管理端单一入口 /admin/ 的 hash 路由 #third-party 内）
router.get('/admin/mch-bindings', AdminMchBindingController.list);
router.put('/admin/mch-bindings/:id/approve', AdminMchBindingController.approve);
router.put('/admin/mch-bindings/:id/reject', AdminMchBindingController.reject);

// 报表统计路由
router.get('/admin/reports/statistics', AdminReportController.getStatistics);

// 财务管理路由
router.get('/admin/finance/overview', AdminFinanceController.getFinanceOverview);

// 佣金配置路由
router.get('/admin/commission/config', AdminFinanceController.getCommissionConfig);
router.put('/admin/commission/config', AdminFinanceController.updateCommissionConfig);

// 订单佣金明细路由
router.get('/admin/orders/:id/commission', AdminFinanceController.getOrderCommission);

// 提现管理路由
router.get('/admin/withdrawals', AdminFinanceController.getWithdrawalList);
router.put('/admin/withdrawals/:id/approve', AdminFinanceController.approveWithdrawal);
router.put('/admin/withdrawals/:id/reject', AdminFinanceController.rejectWithdrawal);
router.put('/admin/withdrawals/:id/processing', AdminFinanceController.processingWithdrawal);

// 佣金管理路由
router.get('/admin/commissions', AdminFinanceController.getCommissionList);
router.get('/admin/commissions/statistics', AdminFinanceController.getCommissionStatistics);

// 系统配置管理路由
router.get('/admin/configs', AdminFinanceController.getSystemConfigs);
router.put('/admin/configs', AdminFinanceController.updateSystemConfig);

// 推荐活动管理路由
router.get('/admin/referral/campaigns', AdminReferralController.getCampaignList);
router.get('/admin/referral/campaigns/:id', AdminReferralController.getCampaignDetail);
router.post('/admin/referral/campaigns', AdminReferralController.createCampaign);
router.put('/admin/referral/campaigns/:id', AdminReferralController.updateCampaign);
router.put('/admin/referral/campaigns/:id/activate', AdminReferralController.activateCampaign);
router.put('/admin/referral/campaigns/:id/pause', AdminReferralController.pauseCampaign);
router.put('/admin/referral/campaigns/:id/end', AdminReferralController.endCampaign);

// 推荐统计和管理路由
router.get('/admin/referral/stats', AdminReferralController.getReferralStats);
router.get('/admin/referral/list', AdminReferralController.getReferralList);

module.exports = router;