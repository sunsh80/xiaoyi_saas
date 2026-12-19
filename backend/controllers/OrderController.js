// backend/controllers/OrderController.js

const Order = require('../models/Order');
const User = require('../models/User');

/**
 * T3.2 状态回调触发（fire-and-forget）。
 * 只第三方订单会真正入队（StatusCallbackService 内部判断 source），普通订单直接跳过。
 * 回调失败绝不影响工人操作主流程。
 */
function fireStatusCallback(order, eventType, extra = {}) {
  const StatusCallbackService = require('../services/StatusCallbackService');
  StatusCallbackService.enqueue(order, eventType, extra).catch(err => {
    console.error(`OrderController status callback ${eventType} error:`, err.message);
  });
}

class OrderController {
  // 创建订单
  static async create(req, res) {
    try {
      const { customer_name, phone, address, items, notes } = req.body;
      const tenantCode = req.tenantCode;

      if (!customer_name || !phone || !address) {
        return res.status(400).json({ success: false, message: '客户姓名、电话和地址为必填项' });
      }

      const orderData = {
        tenant_id: req.currentTenant.id,
        customer_name,
        phone,
        address,
        title: req.body.title || '',
        description: req.body.description || '',
        pickup_address: req.body.pickup_address || '',
        delivery_address: req.body.delivery_address || '',
        pickup_time: req.body.pickup_time || null,
        delivery_time: req.body.delivery_time || null,
        distance: req.body.distance || 0,
        weight: req.body.weight || 0,
        volume: req.body.volume || 0,
        amount: req.body.amount || 0,
        items: JSON.stringify(items || []),
        notes: notes || '',
        status: 'pending',
        created_by: req.user.userId
      };

      const orderId = await Order.create(orderData, tenantCode);
      const createdOrder = await Order.findById(orderId, tenantCode);
      res.status(201).json({ success: true, message: '订单创建成功', data: { id: createdOrder.id, order_no: createdOrder.order_no } });
    } catch (error) {
      console.error('创建订单失败:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  // 获取单个订单
  static async getById(req, res) {
    try {
      const { id } = req.params;
      const tenantCode = req.tenantCode;

      const order = await Order.findById(id, tenantCode);
      // worker 可查看自己抢到的跨租户单；其余角色保持租户隔离。
      const isWorker = req.user && req.user.role === 'worker';
      if (!order || (!isWorker && order.tenant_id !== req.currentTenant.id)) {
        return res.status(404).json({ success: false, message: '订单不存在' });
      }
      if (isWorker && order.assignee_user_id !== req.user.userId) {
        return res.status(403).json({ success: false, message: '无权查看此订单' });
      }

      res.json({ success: true, data: order });
    } catch (error) {
      console.error('获取订单失败:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  // 订单列表（分页）
  static async list(req, res) {
    try {
      const { page = 1, limit = 10, status } = req.query;
      const tenantCode = req.tenantCode;

      const pageNum = Math.max(1, parseInt(page));
      const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
      const offset = (pageNum - 1) * limitNum;

      let conditions = {};

      if (req.user && req.user.role === 'worker') {
        if (status === 'pending') {
          conditions = {
            status: 'pending',
            tenant_id_not: req.currentTenant.id
          };
        } else if (!status) {
          conditions = {
            assignee_user_id: req.user.userId
          };
        } else {
          conditions = {
            status: status,
            assignee_user_id: req.user.userId
          };
        }
      } else if (req.user && (req.user.role === 'admin' || req.user.role === 'platform_admin')) {
        if (status) {
          conditions.status = status;
        }
      } else {
        conditions = { tenant_id: req.currentTenant.id };
        if (status) conditions.status = status;
      }

      const { rows, total } = await Order.list(conditions, { limit: limitNum, offset }, tenantCode);

      res.json({
        success: true,
        data: {
          orders: rows,
          pagination: {
            current: pageNum,
            pageSize: limitNum,
            total,
            pages: Math.ceil(total / limitNum)
          }
        }
      });
    } catch (error) {
      console.error('查询订单列表失败:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  // 工人抢单：公共工人池（tenant_id=NULL）或劳务公司工人，凭 JWT 身份抢 pending 单。
  // 现有 assignOrder 只允许平台管理员手动指定；抢单让 worker 自己接单，使资金链与作业链对齐：
  // 谁抢到 → assignee_user_id → 完单上报 operator.id → SaaS 商家转账给同一人。
  static async claimOrder(req, res) {
    try {
      const { id } = req.params;
      const tenantCode = req.tenantCode;
      const user = req.user;

      if (!user || user.role !== 'worker' || !user.userId) {
        return res.status(403).json({ success: false, message: '只有工人可以抢单' });
      }

      const order = await Order.findById(id, tenantCode);
      if (!order) {
        return res.status(404).json({ success: false, message: '订单不存在' });
      }
      if (order.status !== 'pending') {
        return res.status(409).json({ success: false, message: '订单状态不允许抢单' });
      }
      if (order.assignee_user_id) {
        return res.status(409).json({ success: false, message: '订单已被抢' });
      }

      // 原子抢单：WHERE 同时带 pending + 未分配，防并发重复抢。
      const pool = require('../middleware/tenant').getTenantConnection(tenantCode);
      const [result] = await pool.execute(
        `UPDATE orders SET status = 'assigned', assignee_user_id = ?
         WHERE id = ? AND status = 'pending' AND (assignee_user_id IS NULL OR assignee_user_id = 0)`,
        [user.userId, id]
      );
      if (!result.affectedRows) {
        return res.status(409).json({ success: false, message: '订单已被抢' });
      }

      const updated = await Order.findById(id, tenantCode);
      if (updated) fireStatusCallback(updated, 'order.assigned', { assignee_user_id: user.userId });
      res.json({
        success: true,
        message: '抢单成功',
        data: updated ? updated.toJSON() : { id: Number(id), status: 'assigned' },
      });
    } catch (error) {
      console.error('OrderController.claimOrder error:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  // 分配订单
  static async assignOrder(req, res) {
    try {
      const { id } = req.params;
      const { assigneeId } = req.body;
      const tenantCode = req.tenantCode;

      const order = await Order.findById(id, tenantCode);
      if (!order) {
        return res.status(404).json({ success: false, message: '订单不存在' });
      }

      if (order.status !== 'pending') {
        return res.status(400).json({ success: false, message: '只能分配待处理的订单' });
      }

      // 只有平台管理员可以分配订单
      if (req.user.role !== 'admin' && req.user.role !== 'platform_admin') {
        return res.status(403).json({ success: false, message: '只有平台管理员可以分配订单' });
      }

      // 需要指定接单人ID
      if (!assigneeId) {
        return res.status(400).json({ success: false, message: '需要指定接单人ID' });
      }

      // 获取接单人信息（可能来自任何租户）
      const assignee = await User.findById(assigneeId, tenantCode);

      if (!assignee || assignee.role !== 'worker') {
        return res.status(400).json({ success: false, message: '无效的接单人' });
      }

      // 确保订单不是分配给发布订单的租户的工人
      if (order.tenant_id === assignee.tenant_id) {
        return res.status(400).json({ success: false, message: '不能将订单分配给发布订单的租户的工人' });
      }

      await Order.update(id, {
        status: 'assigned',
        assignee_user_id: assignee.id
      }, tenantCode);

      fireStatusCallback(order, 'order.assigned', { assignee_user_id: assignee.id });
      res.json({ success: true, message: '订单分配成功' });
    } catch (error) {
      console.error('分配订单失败:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  // 开始订单
  static async startOrder(req, res) {
    try {
      const { id } = req.params;
      const tenantCode = req.tenantCode;

      const order = await Order.findById(id, tenantCode);
      // 工人跨租户抢单（公共工人池 / 劳务公司工人看其他租户的 pending 单），
      // 不能再以「订单租户 == 当前租户」拦截，否则抢到也开不了工（原 404 根因）。
      // 改为：worker 只校验自己是接单人；管理员/租户用户保持原租户隔离。
      const isWorker = req.user && req.user.role === 'worker';
      if (!order || (!isWorker && order.tenant_id !== req.currentTenant.id)) {
        return res.status(404).json({ success: false, message: '订单不存在' });
      }

      if (order.status !== 'assigned') {
        return res.status(400).json({ success: false, message: '只能开始已分配的订单' });
      }

      if (order.assignee_user_id !== req.user.userId && req.user.role !== 'admin') {
        return res.status(403).json({ success: false, message: '权限不足操作此订单' });
      }

      await Order.update(id, { status: 'in_progress' }, tenantCode);
      fireStatusCallback(order, 'order.in_progress');
      res.json({ success: true, message: '订单已开始' });
    } catch (error) {
      console.error('开始订单失败:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  // 完成订单
  static async completeOrder(req, res) {
    try {
      const { id } = req.params;
      const tenantCode = req.tenantCode;
      // T10/T11：完单时带上工人上传的装卸凭证；白名单校验，绝不把 body 原样透传给上报。
      const EvidenceService = require('../services/EvidenceService');
      const evidenceUrls = EvidenceService.normalizeEvidenceUrls(
        req.body && req.body.evidence_urls
      );

      const order = await Order.findById(id, tenantCode);
      // 同 startOrder：跨租户抢单的 worker 以「自己是接单人」为准，不再用租户相同拦截。
      const isWorker = req.user && req.user.role === 'worker';
      if (!order || (!isWorker && order.tenant_id !== req.currentTenant.id)) {
        return res.status(404).json({ success: false, message: '订单不存在' });
      }

      if (order.status !== 'in_progress') {
        return res.status(400).json({ success: false, message: '只能完成进行中的订单' });
      }

      if (order.assignee_user_id !== req.user.userId && req.user.role !== 'admin') {
        return res.status(403).json({ success: false, message: '权限不足操作此订单' });
      }

      await Order.update(id, { status: 'completed' }, tenantCode);

      // T3.2 状态回调（order.completed）——与 loading.completed 作业事实分开，各自独立
      fireStatusCallback(order, 'order.completed', {
        completed_at: new Date().toISOString(),
        evidence_urls: evidenceUrls,
      });

      // 装卸上报：第三方来源且 is_loading=true 才上报；fire-and-forget，失败不影响工人完单。
      // 上报服务内部已落 outgoing 日志（IncomingWebhookLog platform_code=xiaoyi_outbound），可事后补报。
      if (order.source === 'third_party' && order.is_loading) {
        const LoadingReportService = require('../services/LoadingReportService');
        LoadingReportService.reportCompleted(order, evidenceUrls).catch(reportErr => {
          console.error('OrderController.completeOrder report error:', reportErr.message);
        });
      }

      res.json({ success: true, message: '订单已完成' });
    } catch (error) {
      console.error('OrderController.completeOrder error:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  // 取消订单
  static async cancelOrder(req, res) {
    try {
      const { id } = req.params;
      const tenantCode = req.tenantCode;

      const order = await Order.findById(id, tenantCode);
      if (!order || order.tenant_id !== req.currentTenant.id) {
        return res.status(404).json({ success: false, message: '订单不存在' });
      }

      if (['completed', 'cancelled'].includes(order.status)) {
        return res.status(400).json({ success: false, message: '无法取消已完成或已取消的订单' });
      }

      await Order.update(id, { status: 'cancelled' }, tenantCode);
      fireStatusCallback(order, 'order.cancelled', { reason: req.body && req.body.reason });
      res.json({ success: true, message: '订单已取消' });
    } catch (error) {
      console.error('取消订单失败:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }

  // 更新订单
  static async updateOrder(req, res) {
    try {
      const { id } = req.params;
      const { customer_name, phone, address, items, notes } = req.body;
      const tenantCode = req.tenantCode;

      const order = await Order.findById(id, tenantCode);
      if (!order || order.tenant_id !== req.currentTenant.id) {
        return res.status(404).json({ success: false, message: '订单不存在' });
      }

      if (order.status === 'completed' || order.status === 'cancelled') {
        return res.status(400).json({ success: false, message: '无法修改已完成或已取消的订单' });
      }

      const updateData = {};
      if (customer_name) updateData.customer_name = customer_name;
      if (phone) updateData.phone = phone;
      if (address) updateData.address = address;
      if (items) updateData.items = JSON.stringify(items);
      if (notes !== undefined) updateData.notes = notes;

      await Order.update(id, updateData, tenantCode);
      res.json({ success: true, message: '订单更新成功' });
    } catch (error) {
      console.error('更新订单失败:', error);
      res.status(500).json({ success: false, message: '服务器内部错误' });
    }
  }
}

// 👇 必须这样导出！
module.exports = OrderController;