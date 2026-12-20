// backend/controllers/PlatformPayableController.js
/**
 * T4.1/T4.2 第三方平台应付通知（校准通道）
 *
 * 路由：POST /api/v1/webhook/incoming/:platform_code/payable
 * 身份：URL 的 platform_code + v2 签名（secret 从平台配置取，不用环境单值）
 * 品牌：服务端按平台 owner_tenant_id 反查，body 带 brand_tenant_id 且不符 → 400
 *
 * 与派单即锁的关系（决策4）：
 *   - 派单时 T2.2 已写 obligation（锁金额）——这是主路径
 *   - 本端点是**校准**：同额 no-op；差额 ≤±10% void+重挂；超阈值挂起等管理员审批
 *   - SaaS 老链路 /saas/payable 不动（它仍以 payable 通知为唯一记账来源）
 *
 * 纪律：fail-closed、参数化 SQL、连接 finally release、审计不落 PII。
 */
'use strict';

const ThirdPartyPlatform = require('../models/ThirdPartyPlatform');
const PayoutLedgerService = require('../services/PayoutLedgerService');
const Sign = require('../utils/webhookSign');
const { getTenantConnection } = require('../middleware/tenant');

const CALIBRATION_TOLERANCE = 0.10; // ±10%
const BIZ_TYPE = 'loading_fee';

async function writeAudit(eventType, platformCode, pointKey, detail) {
  const pool = getTenantConnection('global');
  const connection = await pool.getConnection();
  try {
    await connection.execute(
      `INSERT INTO payout_audit (event_type, request_no, out_bill_no, point_keys, detail)
       VALUES (?, ?, ?, ?, ?)`,
      [eventType, platformCode, null, JSON.stringify([pointKey]), detail]
    );
  } finally {
    connection.release();
  }
}

class PlatformPayableController {
  static async receive(req, res) {
    try {
      const { platform_code } = req.params;
      const rawBody = typeof req.rawBody === 'string' ? req.rawBody : JSON.stringify(req.body || {});
      const headers = Sign.headersFrom(req);

      // 1. 平台身份与签名（v2；secret 从平台配置取）
      const platform = await ThirdPartyPlatform.findByCode(platform_code);
      if (!platform || !platform.api_secret || Number(platform.status) !== 1) {
        return res.status(404).json({ success: false, error: 'PLATFORM_NOT_FOUND' });
      }
      const secrets = [platform.api_secret, platform.api_secret_next].filter(Boolean);
      let verified = false;
      for (const secret of secrets) {
        const r = Sign.verify({ secret, ...headers, rawBody });
        if (r.ok) { verified = true; break; }
      }
      if (!verified) {
        return res.status(401).json({ success: false, error: 'INVALID_SIGNATURE' });
      }

      const payload = req.body || {};
      const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
      const eventType = data.event_type || payload.event_type || '';

      // 2. 冲销（void）
      if (eventType === 'order.loading.payable.void') {
        const voided = await PayoutLedgerService.voidObligation({
          bizType: data.biz_type || BIZ_TYPE, bizRef: data.biz_ref, pointKey: data.point_key,
        });
        return res.status(voided.ok ? 200 : (Number(voided.status) || 500)).json({ success: voided.ok, ...voided });
      }

      // 3. 身份绑定（只补身份、不改金额/状态）
      if (eventType === 'order.loading.payable.identity') {
        const bound = await PayoutLedgerService.bindObligationIdentity({
          bizType: data.biz_type || BIZ_TYPE,
          bizRef: data.biz_ref, pointKey: data.point_key,
          workerUserId: data.worker_user_id || null,
          workerOpenid: data.worker_openid || null,
          authorizationId: null,
          sourceEventId: data.source_event_id || null,
        });
        return res.status(bound.ok ? 200 : (Number(bound.status) || 500)).json({
          success: bound.ok, ...bound,
          payout: { queued: false, code: 'WITHDRAWAL_TRIGGER_REQUIRED' },
        });
      }

      if (eventType !== 'order.loading.payable') {
        return res.status(400).json({ success: false, error: 'UNSUPPORTED_EVENT' });
      }

      // 4. 品牌服务端反查：body 若带 brand_tenant_id 且不符 → 400
      if (data.brand_tenant_id !== undefined && data.brand_tenant_id !== null &&
          Number(data.brand_tenant_id) !== Number(platform.owner_tenant_id)) {
        return res.status(400).json({ success: false, error: 'BRAND_MISMATCH' });
      }
      if (!(Number(platform.owner_tenant_id) > 0)) {
        return res.status(403).json({ success: false, error: 'PLATFORM_NOT_MIGRATED' });
      }

      const amountCents = Number(data.amount_cents);
      if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
        return res.status(400).json({ success: false, error: 'INVALID_AMOUNT' });
      }
      const pointKey = data.point_key;
      const bizRef = data.biz_ref;
      if (!pointKey || !bizRef) {
        return res.status(400).json({ success: false, error: 'MISSING_POINT_KEY_OR_REF' });
      }

      // 5. 校准：查已锁 obligation
      const existing = await PayoutLedgerService.getObligationByPoint({
        bizType: BIZ_TYPE, bizRef, pointKey,
      });
      if (existing && Number(existing.status) !== 0 && existing.status !== 'payable') {
        // 已 paid/void/claimed 的不允许校准覆盖
        return res.status(409).json({ success: false, error: 'OBLIGATION_NOT_CALIBRATABLE', status: existing.status });
      }

      if (!existing) {
        // 派单即锁未挂到（存量单）：按通知金额补挂
        const created = await PayoutLedgerService.recordObligation({
          bizType: BIZ_TYPE, bizRef, pointKey, amountCents,
          brandTenantId: Number(platform.owner_tenant_id),
          payoutChannel: 'xiaoyi',
          sourceEventId: headers.eventId || null,
        });
        return res.status(created.ok ? 201 : (Number(created.status) || 500)).json({ success: created.ok, ...created });
      }

      const locked = Number(existing.amount_cents);
      const diff = Math.abs(amountCents - locked) / locked;
      if (diff < 0.000001) {
        // 同额：no-op 幂等回放
        return res.json({ success: true, duplicate: true, calibration: 'NOOP', amount_cents: locked });
      }

      if (diff > CALIBRATION_TOLERANCE) {
        // 超阈值：挂起等管理员审批，不动账本
        await writeAudit('payout.calibration.pending', platform_code, pointKey,
          `locked=${locked} notified=${amountCents} diff=${(diff * 100).toFixed(2)}%`);
        return res.status(409).json({
          success: false, error: 'CALIBRATION_OVER_THRESHOLD',
          locked_cents: locked, notified_cents: amountCents,
          message: '差异超过 ±10%，已挂起等待管理员审批',
        });
      }

      // 小差：void 原单 + 按通知金额重挂
      const voided = await PayoutLedgerService.voidObligation({ bizType: BIZ_TYPE, bizRef, pointKey });
      if (!voided.ok) {
        return res.status(voided.status || 500).json({ success: false, error: 'VOID_FAILED', ...voided });
      }
      const replaced = await PayoutLedgerService.recordObligation({
        bizType: BIZ_TYPE, bizRef, pointKey, amountCents,
        brandTenantId: Number(platform.owner_tenant_id),
        payoutChannel: 'xiaoyi',
        sourceEventId: headers.eventId || null,
      });
      await writeAudit('payout.calibration.applied', platform_code, pointKey,
        `from=${locked} to=${amountCents} diff=${(diff * 100).toFixed(2)}%`);
      return res.json({ success: replaced.ok, calibration: 'APPLIED', locked_cents: locked, amount_cents: amountCents });
    } catch (error) {
      console.error('PlatformPayableController.receive error:', error.message);
      return res.status(500).json({ success: false, error: 'INTERNAL_ERROR' });
    }
  }
}

module.exports = PlatformPayableController;
