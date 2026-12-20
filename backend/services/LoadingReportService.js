// backend/services/LoadingReportService.js
/**
 * 装卸作业完成上报服务（小蚁 → wuliu-saas）
 *
 * 设计来源：装卸协同-OpenAPI-Diff-统筹设计.md（Diff C/E）
 * 命名权威源：wuliu-saas loading 词根，事件名 loading.completed。
 *
 * 纪律：
 *   - 只上报作业事实，禁止携带/写入订单 status（两套 completed 语义不同）。
 *   - 签名与小蚁入站 SaasWebhookAdapter.verifySignature 对称：
 *     HMAC-SHA256(secret, `${timestamp}.${rawBody}`) → sha256=<hex>
 *   - 幂等键 event_id 确定性生成（order_no + completed），天然去重。
 *   - 失败重试 3 次指数退避（对齐第三方订单API接入指南的回调策略）。
 *   - 出站日志落库，失败可见（不静默丢事件）。
 */
"use strict";

const crypto = require("crypto");
const axios = require("axios");
const ThirdPartyPlatform = require("../models/ThirdPartyPlatform");
const IncomingWebhookLog = require("../models/IncomingWebhookLog");

/**
 * 取接单工人的 openid（SaaS 商家转账收款标识）。
 * 容错：users 表未迁移 004 或查不到时不阻断上报，operator.openid 为 null。
 */
async function resolveWorkerOpenid(order) {
  if (!order || !order.assignee_user_id) return null;
  try {
    const User = require("../models/User");
    // 所有租户 pool 指向同一 MySQL 库（tenant.js getTenantConnection），'global' 即可查
    const worker = await User.findById(order.assignee_user_id, "global");
    return worker && worker.openid ? worker.openid : null;
  } catch (err) {
    // P2-3：修复静默 null。SaaS 侧拿到 null openid 会跳过 identity 通知，
    // 账本停在「未绑身份」；这里必须告警，否则工人钱发不出去却无人知晓。
    console.warn("[LoadingReportService] 工人 openid 解析失败，上报将带 null", {
      userId: order.assignee_user_id,
      message: err && err.message,
    });
    return null;
  }
}

const TARGET_URL =
  process.env.XIAOYI_LOADING_REPORT_URL ||
  "https://api.ifyes.top/api/webhook/incoming/xiaoyi/loading-completed";
const RETRY_DELAYS_MS = [1000, 2000, 4000];
const LEGACY_PLATFORM_CODE = "saas";

function buildSignature(secret, timestamp, payloadString) {
  return (
    "sha256=" +
    crypto
      .createHmac("sha256", secret)
      .update(`${timestamp}.${payloadString}`)
      .digest("hex")
  );
}

/**
 * T3.4：按来源平台解析回执目标 + 密钥。
 * 双轨纪律（跨仓库契约，发布顺序红线）：
 *   - URL：SaaS（code='saas' 或未设置 source_platform_code）走旧 URL；
 *     新第三方租户走平台 callback_url。
 *   - 签名：SaaS 默认 legacy `${ts}.${body}`；SaaS 接收端上双验签后，
 *     由 XIAOYI_WEBHOOK_SIGN_V2=1 把 SaaS 也切到 v2 `${ts}.${eventId}.${body}`，
 *     第三方租户始终 v2。默认不抢跑，切发送端前必须先部署接收端。
 */
async function resolveTarget(order) {
  const code = order.source_platform_code || LEGACY_PLATFORM_CODE;
  const platform = await ThirdPartyPlatform.findByCode(code);
  if (!platform || !platform.api_secret || platform.status !== 1) {
    return { ok: false, error: "PLATFORM_NOT_CONFIGURED" };
  }
  const isSaas = code === LEGACY_PLATFORM_CODE;
  const url = isSaas
    ? (process.env.XIAOYI_LOADING_REPORT_URL || TARGET_URL)
    : (platform.callback_url || null);
  if (!url) return { ok: false, error: "NO_CALLBACK_URL" };
  const Sign = require("../utils/webhookSign");
  const legacy = isSaas && !Sign.useV2();
  return { ok: true, platform, url, legacy };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class LoadingReportService {
  /**
   * 上报装卸作业完成
   * @param {object} order - Order 实例
   * @param {Array<string>} evidenceUrls - 凭证 URL（可选）
   * @returns {Promise<{ok:boolean, duplicate?:boolean, error?:string}>}
   */
  static async reportCompleted(order, evidenceUrls = [], httpClient = axios) {
    // 只有第三方订单且需要装卸才上报
    if (order.source !== "third_party" || !order.is_loading) {
      return { ok: true, skipped: true };
    }

    // T3.4：按来源平台解析目标，不再写死 saas
    const target = await resolveTarget(order);
    if (!target.ok) return { ok: false, error: target.error };
    const { platform, url, legacy } = target;

    const payload = {
      event_type: "loading.completed",
      third_party_order_no: order.third_party_order_no,
      is_loading: true,
      // 站点级：逐点上报表识（OpenAPI StopPoint.id）；订单级装卸无站点时为 null，SaaS 侧兼容。
      stop_point_id: order.stop_point_id || null,
      // 逐点点类型（资金链审查 §4 ①）：同站点 pickup/delivery 靠它精确关账与推 identity；
      // 存量订单级装卸无该列时为 null，SaaS 侧按单点口径兼容。
      point_kind: order.point_kind || null,
      completed_at: this._beijingNow(),
      evidence_urls: Array.isArray(evidenceUrls)
        ? evidenceUrls.slice(0, 9)
        : [],
      operator: {
        type: "xiaoyi_worker",
        id: order.assignee_user_id || null,
        // SaaS 侧商家转账收款标识；未绑定/未迁移时为 null，不阻断上报
        openid: await resolveWorkerOpenid(order),
      },
    };
    // P2-3 出站自检：形状异常不再静默。上报照常发出（装卸事实不能丢），
    // 但要把「SaaS 将跳过 identity」这件事显式告警出来。
    if (!payload.operator.id) {
      console.warn(
        "[LoadingReportService] 接单工人 id 缺失，上报 operator.id=null",
        {
          order_no: order.order_no,
        },
      );
    }
    if (!payload.operator.openid) {
      console.warn(
        "[LoadingReportService] 工人 openid 未绑定，SaaS 侧将跳过 identity 通知",
        {
          order_no: order.order_no,
          worker_user_id: payload.operator.id,
        },
      );
    }
    const payloadString = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const eventId = `${order.order_no}_loading_completed`;
    // T3.4 双轨签名：SaaS 保持旧串（接收端未升级）；新第三方用 v2（eventId 进签名）
    const Sign = require("../utils/webhookSign");
    const signature = legacy
      ? buildSignature(platform.api_secret, timestamp, payloadString)
      : Sign.sign(platform.api_secret, timestamp, eventId, payloadString);

    let lastError = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        const res = await httpClient.post(url, payload, {
          headers: {
            "Content-Type": "application/json",
            "X-Event-ID": eventId,
            "X-Signature": signature,
            "X-Timestamp": timestamp,
          },
          timeout: 15000,
          validateStatus: () => true,
        });
        if (res.status === 200 && res.data && res.data.success) {
          this._log(order, payloadString, "success", eventId);
          // P2-3 闭环：SaaS 侧 payload_warnings 必须在这里可见，不能只躺在对方日志里。
          if (
            Array.isArray(res.data.payload_warnings) &&
            res.data.payload_warnings.length
          ) {
            console.warn("[LoadingReportService] SaaS 回传 payload 告警", {
              eventId,
              issues: res.data.payload_warnings,
            });
          }
          return {
            ok: true,
            duplicate: !!res.data.duplicate,
            payload_warnings: res.data.payload_warnings || [],
          };
        }
        lastError = `HTTP ${res.status}: ${JSON.stringify(res.data || {}).substring(0, 200)}`;
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
      }
      if (attempt < RETRY_DELAYS_MS.length)
        await sleep(RETRY_DELAYS_MS[attempt]);
    }

    this._log(order, payloadString, "failed", eventId, lastError);
    return { ok: false, error: lastError };
  }

  static _beijingNow() {
    const s = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" });
    return s.replace(" ", "T") + "+08:00";
  }

  static async _log(order, rawBody, status, eventId, error) {
    try {
      await IncomingWebhookLog.create({
        platform_code: "xiaoyi_outbound",
        event_type: "loading.completed",
        event_id: eventId,
        raw_body: rawBody,
        mapped_order_id: order.id,
        external_order_no: order.third_party_order_no,
        external_new_status: "loading.completed",
        processing_status: status,
        error_message: error || null,
        signature_valid: 1,
      });
    } catch (logErr) {
      console.error("LoadingReportService._log error:", logErr.message);
    }
  }
}

module.exports = LoadingReportService;
