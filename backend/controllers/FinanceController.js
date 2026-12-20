const Payment = require('../models/Payment');
const Withdrawal = require('../models/Withdrawal');
const Account = require('../models/Account');
const Order = require('../models/Order');
const Commission = require('../models/Commission');
const SystemConfig = require('../models/SystemConfig');
const PayoutIssuanceService = require('../services/PayoutIssuanceService');
const PayoutRiskService = require('../services/PayoutRiskService');

class FinanceController {
  /**
   * 获取用户账户信息
   */
  static async getAccount(req, res) {
    try {
      const userId = req.user.userId;

      const account = await Account.getByUserId(userId);
      if (!account) {
        return res.status(404).json({
          success: false,
          message: '账户不存在'
        });
      }

      res.json({
        success: true,
        data: {
          account: account.toJSON()
        }
      });
    } catch (error) {
      console.error('获取账户信息错误:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }

  /**
   * 发起提现（20:3x 用户拍板 A 方案：记账不发 + 提现另触发）
   *
   * 与旧 withdrawals 审批骨架的区别（对抗式审查）：
   *   · 金额只由 payout_obligations 的 SUM(amount_cents) 整数分派生，禁止用户输入
   *     （旧骨架 parseFloat(amount) + 账户余额冻结，与逐点账本口径冲突、有浮点误差）；
   *   · 不需要 account_info：收款人是账本已绑的 authorization_id / openid，走商家转账；
   *   · 一次提现按 worker_user_id 聚合 payable 点、按 brand_tenant_id 分片逐点发放；
   *   · 重复提现靠 AUTO-<out_bill_no> 幂等回放，不重复出金。
   */
  static async requestWithdrawal(req, res) {
    try {
      const userId = Number(req.user && req.user.userId);
      if (!(userId > 0)) {
        return res.status(401).json({ success: false, message: '未登录或会话无效' });
      }
      const body = req.body || {};
      if (body.amount !== undefined || body.account_info !== undefined) {
        return res.status(400).json({
          success: false,
          code: 'AMOUNT_INPUT_FORBIDDEN',
          message: '提现金额与收款账户由逐点账本派生，不接受输入'
        });
      }
      const result = await PayoutIssuanceService.requestWorkerWithdrawal({
        workerUserId: userId,
        limit: Number(body.limit) > 0 ? Number(body.limit) : 500,
      });
      if (!result.ok) {
        return res.status(result.status || 500).json({ success: false, ...result });
      }
      return res.status(201).json({
        success: true,
        message: result.empty ? '暂无可提现的应付点' : '提现已受理，逐点异步发放',
        data: result,
      });
    } catch (error) {
      console.error('提现申请错误:', error);
      return res.status(500).json({
        success: false,
        message: error.message || '服务器内部错误'
      });
    }
  }

  /**
   * 获取提现记录列表
   */
  static async getWithdrawalHistory(req, res) {
    try {
      const userId = req.user.userId;
      const { status, page = 1, limit = 10 } = req.query;

      const options = {
        limit: parseInt(limit),
        offset: (parseInt(page) - 1) * parseInt(limit),
        status: status || undefined
      };

      const withdrawals = await Withdrawal.getByUserId(userId, options);

      // 获取总数
      const pool = require('../middleware/tenant').getTenantConnection(req.tenantCode || 'global');
      const connection = await pool.getConnection();
      try {
        let countQuery = `SELECT COUNT(*) as count FROM ${Withdrawal.tableName} WHERE user_id = ?`;
        const countParams = [userId];

        if (status) {
          countQuery += ` AND status = ?`;
          countParams.push(status);
        }

        const [countResult] = await connection.execute(countQuery, countParams);
        const totalCount = countResult[0].count;

        res.json({
          success: true,
          data: {
            withdrawals,
            pagination: {
              page: parseInt(page),
              limit: parseInt(limit),
              total: totalCount,
              pages: Math.ceil(totalCount / parseInt(limit))
            }
          }
        });
      } finally {
        connection.release();
      }
    } catch (error) {
      console.error('获取提现记录错误:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }

  /**
   * 获取支付记录列表
   */
  static async getPaymentHistory(req, res) {
    try {
      const userId = req.user.userId;
      const { page = 1, limit = 10, status } = req.query;

      const filters = {
        // 只获取与当前用户相关的支付记录
        $or: [
          { payer_id: userId },
          { payee_id: userId }
        ]
      };

      const options = {
        limit: parseInt(limit),
        offset: (parseInt(page) - 1) * parseInt(limit)
      };

      if (status) {
        filters.status = status;
      }

      const payments = await Payment.getList(filters, options);

      // 获取总数
      const pool = require('../middleware/tenant').getTenantConnection(req.tenantCode || 'global');
      const connection = await pool.getConnection();
      try {
        let countQuery = `SELECT COUNT(*) as count FROM ${Payment.tableName} WHERE (payer_id = ? OR payee_id = ?)`;
        const countParams = [userId, userId];

        if (status) {
          countQuery += ` AND status = ?`;
          countParams.push(status);
        }

        const [countResult] = await connection.execute(countQuery, countParams);
        const totalCount = countResult[0].count;

        res.json({
          success: true,
          data: {
            payments,
            pagination: {
              page: parseInt(page),
              limit: parseInt(limit),
              total: totalCount,
              pages: Math.ceil(totalCount / parseInt(limit))
            }
          }
        });
      } finally {
        connection.release();
      }
    } catch (error) {
      console.error('获取支付记录错误:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }

  /**
   * 模拟支付回调（实际项目中应由第三方支付平台调用）
   */
  static async paymentCallback(req, res) {
    try {
      const { transaction_no, order_id, status } = req.body;

      if (!transaction_no || !order_id) {
        return res.status(400).json({
          success: false,
          message: '缺少必要参数'
        });
      }

      // 查找支付记录
      let payment = await Payment.findByTransactionNo(transaction_no);
      if (!payment) {
        // 如果没有找到交易号对应的记录，尝试用订单ID查找
        payment = await Payment.findByOrderId(order_id);
        if (!payment) {
          return res.status(404).json({
            success: false,
            message: '支付记录不存在'
          });
        }
      }

      if (status === 'success') {
        // 处理支付成功
        await payment.processPaymentSuccess(transaction_no);
        
        // 更新订单状态
        const order = await Order.findById(order_id, req.tenantCode);
        if (order && order.status === 'completed') {
          // 如果订单已完成，计算佣金
          await order.calculateCommission();
        }
      } else if (status === 'failed') {
        // 处理支付失败
        await payment.processPaymentFailure();
      }

      res.json({
        success: true,
        message: '支付回调处理成功'
      });
    } catch (error) {
      console.error('支付回调错误:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }

  /**
   * T5.3 工人救济①可查：查自己名下的应付装卸费。
   * 金额/品牌/商户号只从账本整数分派生，worker_user_id 是唯一过滤维度；
   * 不看请求头里自行声明的租户身份（tenantMiddleware 已定租户）。
   */
  static async getPayable(req, res) {
    try {
      const userId = Number(req.user && req.user.userId);
      if (!(userId > 0)) {
        return res.status(401).json({ success: false, message: '未登录或会话无效' });
      }
      const result = await PayoutRiskService.listPayableForWorker(userId);
      if (!result.ok) {
        return res.status(result.status || 503).json({
          success: false,
          code: result.code || 'LEDGER_UNAVAILABLE',
          message: result.message || '账本不可用'
        });
      }
      res.json({
        success: true,
        data: {
          items: result.items,
          count: result.count,
          total_cents: result.total_cents
        }
      });
    } catch (error) {
      console.error('FinanceController.getPayable error:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }
}

module.exports = FinanceController;