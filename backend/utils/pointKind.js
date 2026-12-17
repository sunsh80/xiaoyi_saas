// backend/utils/pointKind.js
/**
 * 逐点装卸点类型归一化（资金链审查 §4 ①，2026-12-18）
 *
 * 与 SaaS 侧 utils/loadingPointDispatch.js 同口径：只认 pickup / delivery，
 * 脏值/null/布尔一律 null（订单级装卸存量单不带该字段）。
 * 用途：第三方建单入参落库、完单回传 payload 带点类型，
 * 让 SaaS 关账与 identity 通知能精确区分同 stop_point_id 的装货/卸货点。
 *
 * 零依赖、纯函数、不抛异常。
 */
"use strict";

const POINT_KINDS = ["pickup", "delivery"];

function normalizePointKind(value) {
  return typeof value === "string" && POINT_KINDS.includes(value) ? value : null;
}

module.exports = { POINT_KINDS, normalizePointKind };
