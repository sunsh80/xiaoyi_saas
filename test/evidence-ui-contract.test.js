/**
 * test/evidence-ui-contract.test.js —— T10/T11 工人端凭证 UI 静态判据
 * 锁死 WMS 确收交互模式已复用、凭证随完单上报、选填不阻断。
 */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const base = path.join(
  __dirname,
  "..",
  "frontend",
  "miniprogram",
  "pages",
  "orders",
);
// Prettier 统一双引号；归一化成单引号再匹配，避免风格改动造成假红
const js = fs
  .readFileSync(path.join(base, "detail.js"), "utf8")
  .replace(/"/g, "'");
const wxml = fs.readFileSync(path.join(base, "detail.wxml"), "utf8");
const wxss = fs.readFileSync(path.join(base, "detail.wxss"), "utf8");

test("复用 WMS 交互：chooseMedia + compressImage + scanCode 全部接线", () => {
  assert.ok(js.includes("wx.chooseMedia("), "拍照须走 WMS 同款 chooseMedia");
  assert.ok(js.includes("mediaType: ['image']"));
  assert.ok(js.includes("wx.compressImage("), "压缩后再上传，避免超大 base64");
  assert.ok(js.includes("wx.getFileSystemManager().readFile("));
  assert.ok(js.includes("encoding: 'base64'"));
  assert.ok(js.includes("wx.scanCode("), "扫码凭证须走 WMS 同款 scanCode");
  assert.ok(js.includes("scanType: ['qrCode', 'barCode']"));
});

test("上传到小蚁自己的端点，不碰 WMS/SaaS 上传地址", () => {
  assert.ok(js.includes("url: '/v1/evidence/upload'"));
  assert.ok(!js.includes("/wms/api/v1/upload"), "WMS 端点带 WMS token，不可用");
  assert.ok(
    !js.includes("/tenant-web/upload"),
    "SaaS 端点走租户 session，不可用",
  );
  assert.ok(
    !js.includes("wx.uploadFile("),
    "走已有 express.json，不用 multipart",
  );
});

test("扫码 scheme 与后端一致，且不落盘不传裸原文", () => {
  assert.ok(
    js.includes(
      "'evidence://qrcode/' + encodeURIComponent(raw.slice(0, 2000))",
    ),
  );
  const svc = fs.readFileSync(
    path.join(__dirname, "..", "backend", "services", "EvidenceService.js"),
    "utf8",
  );
  assert.ok(svc.includes("evidence://qrcode/"));
});

test("完单带 evidence_urls，且凭证选填不阻断", () => {
  // Prettier 会把对象字面量拆行，只判核心接线
  assert.ok(js.includes("evidence_urls: this.data.evidenceItems.map("));
  assert.ok(
    js.includes("this.setData({ evidenceItems: [] });"),
    "完单后清空待传凭证",
  );
  assert.ok(wxml.includes("选填，无凭证也可完单"));
  const originalModal = js.includes("您确定已完成该订单吗？");
  assert.ok(originalModal, "既有二次确认不得被移除");
});

test("WXML 接线：两个入口 + 预览 + 删除，样式类对齐，不在模板调方法", () => {
  assert.ok(wxml.includes('bind:tap="takeEvidencePhoto"'));
  assert.ok(wxml.includes('bind:tap="scanEvidenceQR"'));
  assert.ok(wxml.includes('src="{{item.displayUrl}}"'));
  assert.ok(wxml.includes('bind:tap="removeEvidence"'));
  assert.ok(wxss.includes(".evidence-thumb"));
  assert.ok(wxss.includes(".evidence-qr"));
  assert.ok(
    wxml.includes('class="evidence-title"') && wxss.includes(".evidence-title"),
  );
  // WXML 不支持模板里调 item.indexOf 之类方法，必须用预处理好的 kind 字段
  assert.ok(!wxml.includes("item.indexOf"));
  assert.ok(js.includes("displayUrl: (app.globalData.baseUrl || '') + url"));
});

test("上报 URL 为相对签名路径，绝不把 base64 直接塞进 evidence_urls", () => {
  assert.ok(
    js.includes("that.addEvidence(res.data.url,"),
    "用后端返回的签名 URL",
  );
  const uploadCall = js.slice(
    js.indexOf("url: '/v1/evidence/upload'"),
    js.indexOf("url: '/v1/evidence/upload'") + 600,
  );
  assert.ok(
    !uploadCall.includes("evidence_urls"),
    "上传响应不得直接混入完单数组",
  );
});
