/**
 * test/point-kind-chain.test.js —— 资金链审查 §4 ① 小蚁侧点类型贯穿判据
 *
 * 锁死：第三方建单 point_kind 入参 → orders 列 → 完单回传 payload 原样带回，
 * 让 SaaS 能精确区分同 stop_point_id 的装货/卸货点（不猜、不串账）。
 * 纯函数 + 静态契约 + mock 出站实跑，不连库、不发外网、不碰钱。
 */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = p => fs.readFileSync(path.join(ROOT, p), "utf8");
const { normalizePointKind } = require("../backend/utils/pointKind");

test("normalizePointKind 只认 pickup/delivery，脏值落 null（存量兼容）", () => {
  assert.strictEqual(normalizePointKind("pickup"), "pickup");
  assert.strictEqual(normalizePointKind("delivery"), "delivery");
  [null, undefined, "", "PICKUP", 1, true, {}, "loading"].forEach(v =>
    assert.strictEqual(normalizePointKind(v), null),
  );
});

test("静态闸门：契约、迁移、模型、控制器四处均含 point_kind", () => {
  const schema = read("openapi/components/schemas/third-party.yaml");
  assert.match(schema, /point_kind:/);
  assert.match(schema, /enum: \[pickup, delivery\]/);
  const migration = read("scripts/migrations/009_add_order_point_kind.sql");
  assert.match(migration, /ADD COLUMN point_kind/);
  assert.match(migration, /information_schema\.COLUMNS/);
  const model = read("backend/models/Order.js");
  assert.match(model, /this\.point_kind = data\.point_kind \|\| null/);
  // 011 在 point_kind 与 callback_url 之间插了 plate_number 列，判据随事实更新
  assert.match(model, /point_kind, plate_number, callback_url/);
  assert.match(model, /orderData\.point_kind \|\| null/);
  assert.match(model, /point_kind: this\.point_kind \|\| null/);
  const controller = read("backend/controllers/ThirdPartyOrderController.js");
  assert.match(controller, /normalizePointKind\(point_kind\)/);
  assert.match(controller, /point_kind: normalizedPointKind/);
});

// ── 完单回传 payload 实跑（mock axios / 平台 / 日志 / 用户）──────────────
const captured = [];
const axiosPath = require.resolve("../backend/node_modules/axios");
require.cache[axiosPath] = {
  id: axiosPath,
  filename: axiosPath,
  loaded: true,
  exports: {
    post: async (url, payload, config) => {
      captured.push({ url, payload, config });
      return { status: 200, data: { success: true, duplicate: false } };
    },
  },
};
const platformPath = require.resolve("../backend/models/ThirdPartyPlatform");
require.cache[platformPath] = {
  id: platformPath,
  filename: platformPath,
  loaded: true,
  exports: { findByCode: async () => ({ api_secret: "pk_secret", status: 1 }) },
};
const logPath = require.resolve("../backend/models/IncomingWebhookLog");
require.cache[logPath] = {
  id: logPath,
  filename: logPath,
  loaded: true,
  exports: { create: async () => ({}) },
};
const userPath = require.resolve("../backend/models/User");
require.cache[userPath] = {
  id: userPath,
  filename: userPath,
  loaded: true,
  exports: { findById: async () => ({ id: 7, openid: "oWorker" }) },
};
const Service = require("../backend/services/LoadingReportService");

const baseOrder = {
  id: 9,
  order_no: "XY202612180001",
  third_party_order_no: "uuid-1-12-pickup",
  source: "third_party",
  is_loading: 1,
  stop_point_id: 12,
  assignee_user_id: 7,
};

test("回传 payload 带 point_kind=pickup，与站点一起构成精确点键", async () => {
  captured.length = 0;
  const r = await Service.reportCompleted({ ...baseOrder, point_kind: "pickup" }, []);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(captured.length, 1);
  assert.strictEqual(captured[0].payload.point_kind, "pickup");
  assert.strictEqual(captured[0].payload.stop_point_id, 12);
  assert.strictEqual(captured[0].payload.operator.openid, "oWorker");
});

test("回传 payload 带 point_kind=delivery；存量订单级无该列为 null", async () => {
  captured.length = 0;
  await Service.reportCompleted({ ...baseOrder, point_kind: "delivery" }, []);
  assert.strictEqual(captured[0].payload.point_kind, "delivery");
  captured.length = 0;
  await Service.reportCompleted({ ...baseOrder, point_kind: undefined }, []);
  assert.strictEqual(captured[0].payload.point_kind, null);
});

test("静态闸门：回传服务不得丢点类型", () => {
  const src = read("backend/services/LoadingReportService.js");
  assert.match(src, /point_kind: order\.point_kind \|\| null/);
});
