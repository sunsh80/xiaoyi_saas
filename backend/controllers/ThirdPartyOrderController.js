// backend/controllers/ThirdPartyOrderController.js

const Order = require('../models/Order');
const ThirdPartyPlatform = require('../models/ThirdPartyPlatform');
const PayoutLedgerService = require('../services/PayoutLedgerService');
const { normalizePointKind } = require('../utils/pointKind');

/**
 * T2.2：按出资方平台反查品牌（brand_tenant_id = 商户号路由键）。
 * 规则：payer 平台就是当前派单方 → 用其 owner_tenant_id（已在 req.currentTenant）；
 *      显式指定其他平台 → 查 third_party_platforms.owner_tenant_id。
 * 查不到时返回 null，让 recordObligation 的 fail-closed 拒绝（绝不猜品牌）。
 */
/**
 * T2.2/T2.3 共用：跨侧点键。派单挂账与取消解锁必须用同一函数生成，
 * 否则 void 找不到 obligation → 订单取消但账挂着 → 风控误判欠付。
 */
function buildPointKey(order) {
  const stopSeg = order.stop_point_id || 'order';
  const kindSeg = order.point_kind || 'order';
  return `${order.order_no}-${stopSeg}-${kindSeg}`;
}

async function resolvePayerBrand(req, payerPlatformCode) {
  const current = req.thirdPartyPlatform;
  if (!payerPlatformCode || payerPlatformCode === current.code) {
    return req.currentTenant.id;
  }
  const payer = await ThirdPartyPlatform.findByCode(payerPlatformCode);
  if (!payer || Number(payer.status) !== 1 || !(Number(payer.owner_tenant_id) > 0)) {
    return null;
  }
  return payer.owner_tenant_id;
}

/**
 * T2.2 派单即锁：装卸费金额校验。
 * is_loading=true 时 loading_fee_cents 必填，>0 且 ≤ 订单金额转分。
 * 给不出装卸费的第三方不允许派装卸单（工人出发前必须确立资金承诺）。
 */
function parseLoadingFeeCents(value, amount, isLoading) {
  if (!isLoading) return { ok: true, cents: null };
  if (value === null || value === undefined || value === '') {
    return { ok: false, error: 'MISSING_LOADING_FEE' };
  }
  const cents = Number(value);
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    return { ok: false, error: 'INVALID_LOADING_FEE' };
  }
  const orderCents = Math.round(Number(amount) * 100);
  if (!Number.isFinite(orderCents) || cents > orderCents) {
    return { ok: false, error: 'LOADING_FEE_EXCEEDS_AMOUNT' };
  }
  return { ok: true, cents };
}

/**
 * 站点级装卸：把第三方传入的 stop_point_id 归一为 OpenAPI StopPoint.id（正整数）。
 * 只认正整数/纯数字字符串，脏值与布尔一律 null（订单级装卸无站点，落 null 不阻断）。
 * 纯函数、无副作用，便于单测。
 */
function normalizeStopPointId(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const n = Number(String(value).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

class ThirdPartyOrderController {
  /**
   * 第三方创建订单
   */
  static async create(req, res) {
    try {
      const {
        third_party_order_no,
        customer_name,
        phone,
        address,
        title,
        description,
        pickup_address,
        delivery_address,
        pickup_time,
        delivery_time,
        distance,
        weight,
        volume,
        amount,
        items,
        notes,
        callback_url,
        is_loading,
        stop_point_id,
        point_kind,
        plate_number,
        loading_fee_cents,
        payer_platform_code
      } = req.body;

      // 站点级装卸：幂等键 third_party_order_no 已含站点 ID，跨系统站点语义以本字段为准。
      const normalizedStopPointId = normalizeStopPointId(stop_point_id);
      // 逐点点类型：与 SaaS loading_fee_points.point_kind 同源，脏值落 null（存量订单级装卸兼容）。
      const normalizedPointKind = normalizePointKind(point_kind);

      const tenantCode = req.tenantCode;
      const platform = req.thirdPartyPlatform;
      const loading = is_loading === true || is_loading === 1;

      // 参数校验
      if (!customer_name || !phone || !address) {
        return res.status(400).json({
          success: false,
          message: '客户姓名、电话和地址为必填项'
        });
      }

      if (!amount || parseFloat(amount) <= 0) {
        return res.status(400).json({
          success: false,
          message: '订单金额必须大于0'
        });
      }

      // T2.2 派单即锁：装卸费校验（is_loading=true 时必填）
      const feeCheck = parseLoadingFeeCents(loading_fee_cents, amount, loading);
      if (!feeCheck.ok) {
        const messages = {
          MISSING_LOADING_FEE: '装卸单必须提供 loading_fee_cents（派单即锁）',
          INVALID_LOADING_FEE: 'loading_fee_cents 必须为正整数分',
          LOADING_FEE_EXCEEDS_AMOUNT: 'loading_fee_cents 不得超过订单金额'
        };
        return res.status(400).json({
          success: false,
          code: feeCheck.error,
          message: messages[feeCheck.error]
        });
      }

      // 检查第三方订单号是否已存在
      if (third_party_order_no) {
        const existingOrder = await Order.findByThirdPartyOrderNo(third_party_order_no, tenantCode);
        if (existingOrder) {
          return res.status(409).json({
            success: false,
            message: '第三方订单号已存在'
          });
        }
      }

      const orderData = {
        tenant_id: req.currentTenant.id,
        customer_name,
        phone,
        address,
        title: title || '',
        description: description || '',
        pickup_address: pickup_address || '',
        delivery_address: delivery_address || '',
        pickup_time: pickup_time || null,
        delivery_time: delivery_time || null,
        distance: distance || 0,
        weight: weight || 0,
        volume: volume || 0,
        amount: amount,
        items: items ? JSON.stringify(items) : '[]',
        notes: notes || '',
        status: 'pending',
        source: 'third_party',
        third_party_order_no: third_party_order_no || null,
        callback_url: callback_url || platform.callback_url || null,
        is_loading: loading ? 1 : 0,
        stop_point_id: normalizedStopPointId,
        point_kind: normalizedPointKind,
        // 进场车辆车牌：SaaS 邻近派发（承运商派车 + 逐点 5km）透传；旧链路不带该字段，落 null 兼容存量。
        plate_number: plate_number ? String(plate_number).trim().slice(0, 32) : null,
        // T2.2 派单即锁：来源/出资方 + 装卸费 + 确定性幂等键
        source_platform_code: platform.code,
        payer_platform_code: payer_platform_code || platform.code,
        loading_fee_cents: feeCheck.cents,
        loading_event_id: loading
          ? `${third_party_order_no || 'order'}_loading_completed`
          : null,
        created_by: null
      };

      const orderId = await Order.create(orderData, tenantCode);
      const createdOrder = await Order.findById(orderId, tenantCode);

      // T2.2 派单即锁：订单创建成功后同步挂应付（无身份 payable）。
      // 补偿语义（非分布式事务）：Order.create 与 recordObligation 各自开连接，
      // 无法跨事务。若挂账失败，回滚订单为 cancelled，避免留下「有单无账」让工人白干。
      if (loading && feeCheck.cents) {
        const pointKey = buildPointKey(createdOrder);
        const brandTenantId = await resolvePayerBrand(req, orderData.payer_platform_code);
        if (!(Number(brandTenantId) > 0)) {
          await Order.update(orderId, { status: 'cancelled' }, tenantCode);
          return res.status(400).json({
            success: false,
            code: 'PAYER_BRAND_UNRESOLVED',
            message: '出资方平台未绑定有效租户，无法挂账，订单已取消'
          });
        }
        const obligation = await PayoutLedgerService.recordObligation({
          bizType: 'loading_fee',
          bizRef: createdOrder.order_no,
          pointKey,
          amountCents: feeCheck.cents,
          // 品牌由服务端按 payer 平台绑定的租户反查，绝不信任 body 传入的 brand
          brandTenantId,
          payoutChannel: 'xiaoyi',
          sourceEventId: orderData.loading_event_id,
        });
        if (!obligation.ok) {
          // 补偿：取消订单，防止「有单无账」
          await Order.update(orderId, { status: 'cancelled' }, tenantCode);
          console.error('ThirdPartyOrderController.create 挂账失败，订单已回滚为 cancelled:', {
            orderId, pointKey, code: obligation.code, message: obligation.message
          });
          return res.status(obligation.status || 500).json({
            success: false,
            code: 'OBLIGATION_RECORD_FAILED',
            message: '装卸费挂账失败，订单已取消，请重试'
          });
        }
      }

      res.status(201).json({
        success: true,
        message: '订单创建成功',
        data: createdOrder.toJSON()
      });
    } catch (error) {
      console.error('ThirdPartyOrderController.create error:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }

  /**
   * 查询第三方订单状态
   */
  static async getByOrderNo(req, res) {
    try {
      const { order_no } = req.params;
      const tenantCode = req.tenantCode;

      const order = await Order.findByOrderNo(order_no, tenantCode);
      if (!order) {
        return res.status(404).json({
          success: false,
          message: '订单不存在'
        });
      }

      // 验证订单来源
      if (order.source !== 'third_party') {
        return res.status(403).json({
          success: false,
          message: '无权查询非第三方订单'
        });
      }

      res.json({
        success: true,
        data: order.toJSON()
      });
    } catch (error) {
      console.error('ThirdPartyOrderController.getByOrderNo error:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }

  /**
   * 取消第三方订单
   */
  static async cancelOrder(req, res) {
    try {
      const { order_no } = req.params;
      const { reason } = req.body;
      const tenantCode = req.tenantCode;

      const order = await Order.findByOrderNo(order_no, tenantCode);
      if (!order) {
        return res.status(404).json({
          success: false,
          message: '订单不存在'
        });
      }

      if (order.source !== 'third_party') {
        return res.status(403).json({
          success: false,
          message: '无权操作非第三方订单'
        });
      }

      if (['completed', 'cancelled'].includes(order.status)) {
        return res.status(400).json({
          success: false,
          message: '无法取消已完成或已取消的订单'
        });
      }

      await Order.update(order.id, { status: 'cancelled' }, tenantCode);

      // T2.3 取消订单同步解锁：void 对应应付，防止工人没干活却挂着 payable
      // 被风控误判为欠付敞口。已 paid 的返回 ALREADY_PAID_MANUAL_RECOVERY（人工处理），
      // 不阻断取消主流程；找不到 obligation 只告警（存量老单可能没挂过账）。
      if (order.source === 'third_party' && order.is_loading) {
        const voided = await PayoutLedgerService.voidObligation({
          bizType: 'loading_fee',
          bizRef: order.order_no,
          pointKey: buildPointKey(order),
        });
        if (!voided.ok && voided.code !== 'OBLIGATION_NOT_FOUND') {
          console.error('ThirdPartyOrderController.cancelOrder void 应付失败:', {
            orderNo: order.order_no, code: voided.code, message: voided.message
          });
        }
      }

      // T3.2 统一状态回调（v2 签名）——替换旧 CallbackService 的 order_cancel（旧签名算法）。
      // 与 OrderController.cancelOrder 的 order.cancelled 是同一事件，避免第三方收到两套签名。
      const StatusCallbackService = require('../services/StatusCallbackService');
      StatusCallbackService.enqueue(order, 'order.cancelled', { reason }).catch(err => {
        console.error('ThirdPartyOrderController.cancelOrder callback error:', err.message);
      });

      const updatedOrder = await Order.findById(order.id, tenantCode);

      res.json({
        success: true,
        message: '订单已取消',
        data: updatedOrder.toJSON()
      });
    } catch (error) {
      console.error('ThirdPartyOrderController.cancelOrder error:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }

  /**
   * 对账查询
   */
  static async reconciliation(req, res) {
    try {
      const { startDate, endDate, page = 1, limit = 20 } = req.query;
      const tenantCode = req.tenantCode;

      if (!startDate || !endDate) {
        return res.status(400).json({
          success: false,
          message: '开始日期和结束日期为必填项'
        });
      }

      const pageNum = Math.max(1, parseInt(page));
      const limitNum = Math.min(100, Math.max(1, parseInt(limit)));
      const offset = (pageNum - 1) * limitNum;

      const result = await Order.findByDateRange(
        startDate,
        endDate,
        tenantCode,
        { limit: limitNum, offset }
      );

      res.json({
        success: true,
        data: {
          orders: result.rows.map(order => order.toJSON()),
          pagination: {
            page: pageNum,
            pageSize: limitNum,
            total: result.total,
            pages: Math.ceil(result.total / limitNum)
          },
          summary: {
            total_amount: result.totalAmount,
            order_count: result.total
          }
        }
      });
    } catch (error) {
      console.error('ThirdPartyOrderController.reconciliation error:', error);
      res.status(500).json({
        success: false,
        message: '服务器内部错误'
      });
    }
  }
}

module.exports = ThirdPartyOrderController;
module.exports.normalizeStopPointId = normalizeStopPointId;
