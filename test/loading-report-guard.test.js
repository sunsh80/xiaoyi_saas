/**
 * test/loading-report-guard.test.js —— P2-3 出站自检判据（2026-12-18）
 * 修复「openid 解析失败静默 null」：SaaS 拿到 null 会跳过 identity，
 * 账本停在未绑身份；这里必须告警，且 SaaS 回传的 payload_warnings 必须闭环可见。
 */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const captured = [];
let nextResponse = { status: 200, data: { success: true, duplicate: false } };
const axiosPath = require.resolve("../backend/node_modules/axios");
require.cache[axiosPath] = {
  id: axiosPath,
  filename: axiosPath,
  loaded: true,
  exports: {
    post: async (url, payload, config) => {
      captured.push({ url, payload, config });
      return nextResponse;
    },
  },
};

const platformPath = require.resolve("../backend/models/ThirdPartyPlatform");
require.cache[platformPath] = {
  id: platformPath,
  filename: platformPath,
  loaded: true,
  exports: {
    findByCode: async () => ({ api_secret: "p23_secret", status: 1 }),
  },
};

const logPath = require.resolve("../backend/models/IncomingWebhookLog");
require.cache[logPath] = {
  id: logPath,
  filename: logPath,
  loaded: true,
  exports: { create: async () => ({}) },
};

// User 模型可切换：正常 / null / 抛错
let workerLookup = async () => ({ id: 7, openid: "oXiaoYiWorker" });
const userPath = require.resolve("../backend/models/User");
require.cache[userPath] = {
  id: userPath,
  filename: userPath,
  loaded: true,
  exports: { findById: (...a) => workerLookup(...a) },
};

const warns = [];
const origWarn = console.warn;
console.warn = (...a) => warns.push(a);

const Service = require("../backend/services/LoadingReportService");
const order = {
  source: "third_party",
  is_loading: 1,
  order_no: "XY-P23-001",
  third_party_order_no: "ORD-P23-001",
  assignee_user_id: 7,
  id: 1,
  stop_point_id: 51,
};

test("openid 未绑定：照常上报但显式告警，payload 带 null", async () => {
  captured.length = 0;
  warns.length = 0;
  nextResponse = { status: 200, data: { success: true, duplicate: false } };
  workerLookup = async () => ({ id: 7, openid: null });
  const res = await Service.reportCompleted(order);
  assert.strictEqual(res.ok, true, "装卸事实不能因 openid 缺失而丢");
  assert.strictEqual(captured[0].payload.operator.openid, null);
  assert.ok(
    warns.some((w) => w.some((x) => String(x).includes("openid 未绑定"))),
    "未绑定必须告警，不能静默",
  );
  assert.ok(
    warns.some((w) => w.some((x) => String(x).includes("跳过 identity"))),
  );
});

test("openid 查询抛错：告警并带 userId，不上报异常", async () => {
  warns.length = 0;
  workerLookup = async () => {
    throw new Error("db down");
  };
  const res = await Service.reportCompleted(order);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(
    captured[captured.length - 1].payload.operator.openid,
    null,
  );
  assert.ok(
    warns.some(
      (w) =>
        w.some((x) => String(x).includes("openid 解析失败")) &&
        w.some((x) => x && x.userId === 7),
    ),
  );
});

test("接单工人 id 缺失也告警", async () => {
  warns.length = 0;
  workerLookup = async () => ({ id: 7, openid: "oGuard" });
  await Service.reportCompleted({ ...order, assignee_user_id: null });
  assert.ok(
    warns.some((w) => w.some((x) => String(x).includes("接单工人 id 缺失"))),
  );
});

test("SaaS 回传 payload_warnings 闭环：透传到调用方并告警", async () => {
  warns.length = 0;
  nextResponse = {
    status: 200,
    data: {
      success: true,
      duplicate: false,
      payload_warnings: ["LEGACY_TOPLEVEL_WORKER_OPENID"],
    },
  };
  workerLookup = async () => ({ id: 7, openid: "oGuard" });
  const res = await Service.reportCompleted(order);
  assert.deepStrictEqual(res.payload_warnings, [
    "LEGACY_TOPLEVEL_WORKER_OPENID",
  ]);
  assert.ok(
    warns.some((w) =>
      w.some((x) => String(x).includes("SaaS 回传 payload 告警")),
    ),
    "SaaS 侧诊断必须在小蚁侧可见",
  );
});

test("静态闸门：出站自检不可回退", () => {
  const src = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "backend",
      "services",
      "LoadingReportService.js",
    ),
    "utf8",
  );
  assert.ok(src.includes("openid 未绑定，SaaS 侧将跳过 identity 通知"));
  assert.ok(src.includes("工人 openid 解析失败，上报将带 null"));
  assert.ok(src.includes("接单工人 id 缺失"));
  assert.ok(src.includes("SaaS 回传 payload 告警"));
  assert.ok(src.includes("payload_warnings: res.data.payload_warnings || []"));
  console.warn = origWarn;
});
