// backend/controllers/MchTransferController.js
/**
 * 小蚁侧商家转账入口（P2-6d X1）
 *
 * 三个端点：
 *   ① transferNotify  —— 微信 MCHTRANSFER.BILL.FINISHED 回执（APIv3 解密后按 out_bill_no 关账）；
 *   ② receivePayable  —— SaaS 侧「应付小蚁 / 冲销」通知（HMAC 对称校验，落通用应付账本）；
 *   ③ requestPayout   —— 发放演练入口（apiKeyAuth 保护，dry_run 不调用微信）。
 *
 * 20:3x（用户拍板 A 方案 = 记账不发 + 提现另触发）：② 的 identity 分支
 *   **只补身份、把点留在 payable，不再自动发放**；响应 payout 固定
 *   {queued:false, code:'WITHDRAWAL_TRIGGER_REQUIRED'}，表明改由工人提现触发。
 *   发放由 PayoutIssuanceService.requestWorkerWithdrawal 按 worker 聚合、
 *   按账本 brand_tenant_id 分片逐点入 PayoutDispatchQueue（X3b 队列能力保留）。
 *   ⑪ A：identity 补 authorization_id 时按 point_key 反查账本品牌，不再用环境单值 76。
 *
 * 红线：
 *   · 转账回执地址与支付回调分开；解密失败必须回非 2xx 让微信重试（SaaS 990038 事故）；
 *   · 未验签 / 配置缺失 / 通道非 xiaoyi 一律 fail-closed；
 *   · 幂等只认 request_no / out_bill_no，SYSTEM_ERROR 不换号；
 *   · 密钥与 PII 不打印、不进日志。
 */
'use strict';

const {
  decryptCallbackResource,
  verifyIncomingHmac,
} = require('../utils/mchTransferCrypto');
const MchTransferService = require('../services/MchTransferService');
const PayoutLedgerService = require('../services/PayoutLedgerService');
const SaasPayoutNotifier = require('../services/webhook/SaasPayoutNotifier');
const MchTransferAuthorizationService = require('../services/MchTransferAuthorizationService');
const PayoutIssuedCloser = require('../services/PayoutIssuedCloser');

class MchTransferController {
  /** 微信商家转账回执（无需鉴权，靠 APIv3 解密与 out_bill_no 匹配） */
  static async transferNotify(req, res) {
    try {
      const body = req.body || {};
      const resource = body.resource;
      if (!resource || !resource.ciphertext) {
        return res.status(400).json({ code: 'FAIL', message: '回调数据不完整' });
      }
      // 多候选密钥试解：APIv3 密钥可能分布在 WECHAT_API_V3_KEY / WECHAT_API_KEY
      // （与 SaaS wechatTransferNotify 的既有兜底口径一致）。
      const candidates = [process.env.WECHAT_API_V3_KEY, process.env.WECHAT_API_KEY].filter(Boolean);
      const payload = decryptCallbackResource(resource, candidates);
      if (!payload) {
        console.error('MchTransferController.transferNotify error: 回调解密失败');
        return res.status(500).json({ code: 'FAIL', message: '回调解密失败' });
      }
      const closed = await PayoutLedgerService.closeByNotify(payload);
      if (!closed.ok) {
        console.error('MchTransferController.transferNotify error: 关账失败', closed.code);
        return res.status(closed.status || 500).json({ code: 'FAIL', message: closed.code });
      }
      // ③ 已付事实出站回写 SaaS：ACK 之后 fire-and-forget，微信回执 RT 不含出站 RT；
      // 出站失败写 payout_audit 留痕，由小蚁对账 ⑦ 段发现并补偿，不回滚已关账状态。
      if (closed.state === 'success' && closed.pointKeys && closed.pointKeys.length) {
        SaasPayoutNotifier.notifyPaid({
          outBillNo: closed.outBillNo,
          pointKeys: closed.pointKeys,
        }).catch(err => {
          console.error('MchTransferController.transferNotify: paid notify 异常（由对账补偿）', err.message);
        });
      }
      return res.status(200).json({ code: 'SUCCESS', message: 'OK' });
    } catch (error) {
      console.error('MchTransferController.transferNotify error:', error);
      return res.status(500).json({ code: 'FAIL', message: '服务器内部错误' });
    }
  }

  /** SaaS 应付/冲销通知（HMAC-SHA256 对称，与 SaaS xiaoyiLoadingCompleted 同款） */
  static async receivePayable(req, res) {
    try {
      const rawBody = typeof req.rawBody === 'string' ? req.rawBody : JSON.stringify(req.body || {});
      const valid = verifyIncomingHmac(
        process.env.XIAOYI_WEBHOOK_SECRET,
        req.headers['x-timestamp'],
        req.headers['x-signature'],
        rawBody
      );
      if (!valid) {
        return res.status(401).json({ success: false, error: 'INVALID_SIGNATURE' });
      }
      const payload = req.body || {};
      const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
      const eventType = payload.event_type || data.event_type || '';
      if (eventType === 'order.loading.payable.void') {
        const voided = await PayoutLedgerService.voidObligation({
          bizType: data.biz_type || 'loading_fee',
          bizRef: data.biz_ref,
          pointKey: data.point_key,
        });
        // voidObligation 的 status 是账本状态（void），不是 HTTP 状态码，不能混用
        return res.status(voided.ok ? 200 : (Number(voided.status) || 500)).json({ success: voided.ok, ...voided });
      }
      // X2b：该点完成回传后的 identity 更新（逐点独立，只补身份、不改金额/状态）。
      if (eventType === 'order.loading.payable.identity') {
        // ⑪ A + 方案 1：品牌一律从账本按 point_key 反查，不再用环境单值 76。
        // 授权单号是商户号维度：A 品牌商户号绝不能拿 B 品牌的 authorization_id 出金。
        const bizType = data.biz_type || 'loading_fee';
        let brandTenantId = null;
        try {
          const obligation = await PayoutLedgerService.getObligationByPoint({
            bizType, bizRef: data.biz_ref, pointKey: data.point_key,
          });
          brandTenantId = obligation && Number(obligation.brand_tenant_id) > 0
            ? Number(obligation.brand_tenant_id) : null;
        } catch {
          brandTenantId = null;
        }
        // A2 甲：授权单号由小蚁侧授权表维护，SaaS 的 identity 通知通常不带该字段。
        // 按 (账本品牌, worker) 从本地已生效授权补齐，使 resolveReceiver 走免确认路径；
        // 查不到或品牌不明则保持 null，由账本已绑的 openid 走路径内降级，绝不猜值。
        let authorizationId = data.authorization_id || null;
        if (!authorizationId && data.worker_user_id && brandTenantId) {
          try {
            authorizationId = await MchTransferAuthorizationService.findActiveByWorker({
              brandTenantId,
              workerUserId: data.worker_user_id,
            });
          } catch {
            authorizationId = null;
          }
        }
        const bound = await PayoutLedgerService.bindObligationIdentity({
          bizType,
          bizRef: data.biz_ref,
          pointKey: data.point_key,
          workerUserId: data.worker_user_id || null,
          workerOpenid: data.worker_openid || null,
          authorizationId,
          authorizationBrandTenantId: authorizationId ? brandTenantId : null,
          sourceEventId: data.source_event_id || null,
        });
        // 方案 1「记账不发 + 提现另触发」：identity 只补身份、把点留在 payable，
        // 不再自动入队。发放由工人在小蚁侧发起提现时按品牌分片逐点触发。
        const response = { success: bound.ok, ...bound };
        if (bound.ok) {
          response.payout = { queued: false, code: 'WITHDRAWAL_TRIGGER_REQUIRED' };
        }
        return res.status(bound.ok ? 200 : (bound.status || 500)).json(response);
      }
      if (eventType !== 'order.loading.payable') {
        return res.status(400).json({ success: false, error: 'UNSUPPORTED_EVENT' });
      }
      const amountCents = MchTransferService.toCents(data.amount);
      if (amountCents === null) {
        return res.status(400).json({ success: false, error: 'INVALID_AMOUNT' });
      }
      const recorded = await PayoutLedgerService.recordObligation({
        bizType: data.biz_type || 'loading_fee',
        bizRef: data.biz_ref,
        pointKey: data.point_key,
        workerUserId: data.worker_user_id || null,
        workerOpenid: data.worker_openid || null,
        authorizationId: data.authorization_id || null,
        amountCents,
        brandTenantId: data.brand_tenant_id,
        payoutChannel: data.payout_channel || 'xiaoyi',
        sourceEventId: data.source_event_id || null,
      });
      // recordObligation 的 status 是账本状态（payable），不是 HTTP 状态码
      return res.status(recorded.ok ? 201 : (Number(recorded.status) || 500)).json({ success: recorded.ok, ...recorded });
    } catch (error) {
      console.error('MchTransferController.receivePayable error:', error);
      return res.status(500).json({ success: false, error: 'INTERNAL_ERROR' });
    }
  }

  /** 发放演练入口：按点生成发放单 + dry_run 回放微信请求体（apiKeyAuth 保护） */
  static async requestPayout(req, res) {
    try {
      const { request_no, obligation_id, receiver } = req.body || {};
      if (!request_no || !obligation_id || !receiver || !receiver.type || !receiver.ref) {
        return res.status(400).json({ success: false, error: 'MISSING_OR_INVALID_PARAMS' });
      }
      const obligation = await PayoutLedgerService.getObligation(obligation_id);
      if (!obligation) {
        return res.status(404).json({ success: false, error: 'OBLIGATION_NOT_FOUND' });
      }
      if (obligation.payout_channel !== PayoutLedgerService.CHANNEL_XIAOYI) {
        return res.status(403).json({ success: false, error: 'CHANNEL_NOT_ENABLED' });
      }
      const outBillNo = MchTransferService.resolveOutBillNo({
        bizType: obligation.biz_type,
        bizRef: obligation.biz_ref,
        pointKey: obligation.point_key,
      });
      if (!outBillNo) {
        return res.status(400).json({ success: false, error: 'OUT_BILL_NO_UNAVAILABLE' });
      }
      // X2b：发放单 dry_run 与商户配置/真实开关一致，不再恒为 1。
      let dryRun = true;
      try {
        const cfg = await MchTransferService.loadConfig(Number(obligation.brand_tenant_id));
        dryRun = !(cfg && Number(cfg.dry_run) === 0 && process.env.XIAOYI_PAYOUT_REAL === 'true');
      } catch (cfgErr) {
        console.error('MchTransferController.requestPayout error: 商户配置读取失败，保持 dry_run');
      }
      const created = await PayoutLedgerService.createPayoutOrder({
        requestNo: request_no,
        outBillNo,
        obligationIds: [obligation_id],
        amountCents: Number(obligation.amount_cents),
        brandTenantId: Number(obligation.brand_tenant_id),
        receiver,
        payoutChannel: obligation.payout_channel,
        dryRun,
      });
      if (!created.ok) {
        return res.status(created.status || 500).json({ success: false, ...created });
      }
      const transfer = await MchTransferService.executeTransfer({
        brandTenantId: Number(obligation.brand_tenant_id),
        outBillNo,
        amountCents: Number(obligation.amount_cents),
        receiver,
      });
      if (!transfer.ok) {
        // 发放单已 claim，不回滚：SYSTEM_ERROR 用原 out_bill_no 重试（禁止换号）
        return res.status(transfer.status || 502).json({
          success: false,
          request_no,
          out_bill_no: outBillNo,
          ...transfer,
        });
      }
      // X3 前置：真实出金成功后落微信单据号 + package_info 凭证；
      // A2 甲免确认端点无回执，由 PayoutIssuedCloser 同步关账 + 已付出站（失败只告警，不回滚）。
      if (!transfer.dry_run) {
        try {
          await PayoutIssuedCloser.recordAndClose(transfer, outBillNo);
        } catch (issuedErr) {
          console.error('MchTransferController.requestPayout error: 凭证/关账异常', issuedErr.message);
        }
      }
      return res.status(200).json({
        success: true,
        request_no,
        out_bill_no: outBillNo,
        duplicate: !!created.duplicate,
        dry_run: !!transfer.dry_run,
        requestBody: transfer.requestBody || null,
        ...(transfer.dry_run ? {} : {
          transfer_bill_no: transfer.transfer_bill_no || '',
          package_info: transfer.package_info || '',
          state: transfer.state || '',
        }),
      });
    } catch (error) {
      console.error('MchTransferController.requestPayout error:', error);
      return res.status(500).json({ success: false, error: 'INTERNAL_ERROR' });
    }
  }
}

module.exports = MchTransferController;
