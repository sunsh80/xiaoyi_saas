/**
 * test/evidence-complete-order.test.js —— T10/T11 完单透传判据
 * 锁死 OrderController.completeOrder 不再硬编码 reportCompleted(order, [])。
 */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

let orderRow = {
  id: 1,
  status: "in_progress",
  source: "third_party",
  is_loading: true,
  assignee_user_id: 7,
  tenant_id: 1,
};
require.cache[require.resolve("../backend/models/Order")] = {
  id: require.resolve("../backend/models/Order"),
  filename: require.resolve("../backend/models/Order"),
  loaded: true,
  exports: {
    findById: async () => orderRow,
    update: async () => ({ changes: 1 }),
  },
};

let reportArgs = null;
require.cache[require.resolve("../backend/services/LoadingReportService")] = {
  id: require.resolve("../backend/services/LoadingReportService"),
  filename: require.resolve("../backend/services/LoadingReportService"),
  loaded: true,
  exports: {
    reportCompleted: async (...a) => {
      reportArgs = a;
      return { ok: true };
    },
  },
};

const Controller = require("../backend/controllers/OrderController");

function makeCtx(body) {
  return {
    params: { id: "1" },
    tenantCode: "t1",
    currentTenant: { id: 1 },
    user: { userId: 7, role: "worker" },
    body: body || {},
    statusCode: 200,
    jsonData: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(d) {
      this.jsonData = d;
      return this;
    },
  };
}

async function tick() {
  await new Promise((r) => setImmediate(r));
}

test("完单带 evidence_urls：白名单后的数组透传给 reportCompleted", async () => {
  reportArgs = null;
  const ctx = makeCtx({
    evidence_urls: [
      "/api/v1/evidence/abc.def",
      42,
      "x".repeat(5000),
      "evidence://qrcode/SF-1",
    ],
  });
  await Controller.completeOrder(ctx, ctx);
  await tick();
  assert.strictEqual(ctx.jsonData.success, true);
  assert.ok(reportArgs, "装卸单必须触发上报");
  assert.deepStrictEqual(reportArgs[1], [
    "/api/v1/evidence/abc.def",
    "evidence://qrcode/SF-1",
  ]);
});

test("完单无证据/脏入参：上报空数组，不阻断完单", async () => {
  for (const body of [
    {},
    { evidence_urls: null },
    { evidence_urls: "not-array" },
  ]) {
    reportArgs = null;
    const ctx = makeCtx(body);
    await Controller.completeOrder(ctx, ctx);
    await tick();
    assert.strictEqual(ctx.jsonData.success, true);
    assert.deepStrictEqual(reportArgs[1], []);
  }
});

test("非装卸第三方单不上报；非接单人 403", async () => {
  reportArgs = null;
  const saved = orderRow;
  orderRow = { ...saved, is_loading: false };
  await Controller.completeOrder(
    makeCtx({ evidence_urls: ["u"] }),
    makeCtx({}),
  );
  await tick();
  assert.strictEqual(reportArgs, null);
  orderRow = saved;
  const ctx = makeCtx({});
  ctx.user = { userId: 999, role: "worker" };
  await Controller.completeOrder(ctx, ctx);
  assert.strictEqual(ctx.statusCode, 403);
});

test("静态闸门：硬编码空数组已消除，白名单校验接线存在", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "backend", "controllers", "OrderController.js"),
    "utf8",
  );
  assert.ok(!src.includes("reportCompleted(order, [])"), "不得再硬编码空证据");
  assert.ok(src.includes("reportCompleted(order, evidenceUrls)"));
  assert.ok(src.includes("normalizeEvidenceUrls("));
  const routes = fs.readFileSync(
    path.join(__dirname, "..", "backend", "routes", "api.js"),
    "utf8",
  );
  assert.ok(routes.includes("router.post('/v1/evidence/upload'"));
  assert.ok(routes.includes("router.get('/v1/evidence/:token'"));
  const tenant = fs.readFileSync(
    path.join(__dirname, "..", "backend", "middleware", "tenant.js"),
    "utf8",
  );
  assert.ok(
    tenant.includes(
      "req.method === 'GET' && req.originalUrl.includes('/v1/evidence/')",
    ),
  );
});
