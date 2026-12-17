/**
 * test/evidence-service.test.js —— T10/T11 装卸凭证服务判据（2026-12-18）
 * 零依赖 base64 上传 + HMAC 签名 URL，不连库、不碰钱。
 */
"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("crypto");

const TMP = path.join(os.tmpdir(), `xiaoyi-evidence-test-${process.pid}`);
fs.mkdirSync(TMP, { recursive: true });
process.env.EVIDENCE_DIR = TMP;
process.env.EVIDENCE_URL_SECRET = "your_evidence_secret_placeholder";

const S = require("../backend/services/EvidenceService");

// 1x1 PNG / JPEG magic bytes（只需头部合法，不要求完整图片可解码）
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 7),
]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff]),
  Buffer.alloc(32, 3),
]);

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("密钥缺失 fail-closed，绝不生成无签名 URL", () => {
  const origSecret = process.env.EVIDENCE_URL_SECRET;
  const origJwt = process.env.JWT_SECRET;
  delete process.env.EVIDENCE_URL_SECRET;
  delete process.env.JWT_SECRET;
  const r = S.storeEvidence({ base64: PNG.toString("base64") });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, "NO_SECRET");
  process.env.EVIDENCE_URL_SECRET = origSecret;
  if (origJwt) process.env.JWT_SECRET = origJwt;
});

test("图片校验：非法 base64 / 超大小 / 非图片 / MIME 与 magic 不符一律拒", () => {
  assert.strictEqual(S.storeEvidence({ base64: "" }).code, "BAD_IMAGE");
  assert.strictEqual(
    S.storeEvidence({ base64: "not-base64!!" }).code,
    "BAD_BASE64",
  );
  const tooBig = Buffer.concat([PNG, Buffer.alloc(S.MAX_BYTES + 1, 1)]);
  assert.strictEqual(
    S.storeEvidence({ base64: tooBig.toString("base64") }).code,
    "BAD_SIZE",
  );
  assert.strictEqual(
    S.storeEvidence({
      base64: Buffer.from("<html>evil</html>").toString("base64"),
      mime: "image/png",
    }).code,
    "BAD_MIME",
  );
  assert.strictEqual(
    S.storeEvidence({ base64: PNG.toString("base64"), mime: "image/jpeg" })
      .code,
    "MIME_MISMATCH",
  );
});

test("存证 → 签名 URL → 读回往返；URL 带 exp 且不可篡改", () => {
  const r = S.storeEvidence({
    userId: 42,
    base64: PNG.toString("base64"),
    mime: "image/png",
  });
  assert.strictEqual(r.ok, true);
  assert.match(r.url, /^\/api\/v1\/evidence\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.strictEqual(r.contentType, "image/png");
  const token = r.url.split("/").pop();
  const back = S.resolveEvidence(token);
  assert.strictEqual(back.ok, true);
  assert.strictEqual(back.contentType, "image/png");
  assert.deepStrictEqual(back.buffer, PNG);
  // 篡改签名 / 截断 / 乱码都拒
  const bad = token.slice(0, -2) + "AA";
  assert.strictEqual(S.resolveEvidence(bad).code, "INVALID_TOKEN");
  assert.strictEqual(S.resolveEvidence("garbage").code, "INVALID_TOKEN");
  assert.strictEqual(S.resolveEvidence(null).code, "INVALID_TOKEN");
});

test("签名 URL 过期后拒绝读取", () => {
  const past = Math.floor(Date.now() / 1000) - S.TTL_SECONDS - 100;
  const token = S.sign({ k: "expired", e: "png", u: 1, exp: past });
  assert.strictEqual(S.resolveEvidence(token).code, "INVALID_TOKEN");
});

test("文件名由服务端随机生成，不信客户端扩展名；落盘权限 0600", () => {
  const r = S.storeEvidence({
    base64: JPEG.toString("base64"),
    mime: "image/jpeg",
  });
  assert.strictEqual(r.ok, true);
  const token = r.url.split("/").pop();
  const body = JSON.parse(
    Buffer.from(token.split(".")[0], "base64url").toString("utf8"),
  );
  assert.match(body.k, /^[0-9a-f]{32}$/);
  assert.strictEqual(body.e, "jpg");
  const st = fs.statSync(path.join(TMP, `${body.k}.${body.e}`));
  assert.strictEqual(st.mode & 0o777, 0o600);
});

test("扫码凭证：scheme 编码、原文截断、空值拒绝", () => {
  const u = S.scanEvidenceUrl("  SF-123456/上海#1  ");
  assert.strictEqual(u, "evidence://qrcode/SF-123456%2F%E4%B8%8A%E6%B5%B7%231");
  assert.strictEqual(S.scanEvidenceUrl(""), null);
  assert.strictEqual(S.scanEvidenceUrl(123), null);
  assert.ok(
    S.scanEvidenceUrl("x".repeat(5000)).length < 3000,
    "超长原文须截断",
  );
});

test("完单 evidence_urls 白名单：非数组、非字符串、超长、超 9 条全部收敛", () => {
  assert.deepStrictEqual(S.normalizeEvidenceUrls(null), []);
  assert.deepStrictEqual(S.normalizeEvidenceUrls("x"), []);
  assert.deepStrictEqual(S.normalizeEvidenceUrls([1, null, {}, "ok"]), ["ok"]);
  assert.deepStrictEqual(S.normalizeEvidenceUrls(["x".repeat(5000)]), []);
  assert.strictEqual(
    S.normalizeEvidenceUrls(Array.from({ length: 20 }, (_, i) => `u${i}`))
      .length,
    9,
  );
});

test("静态闸门：不引 multipart 依赖、不改订单 status、签名常量不可退化", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "backend", "services", "EvidenceService.js"),
    "utf8",
  );
  // 只查真实 require，选型注释里提到的库名不算违规
  assert.ok(
    !/require\(["'](?:multer|busboy|formidable)["']\)/.test(src),
    "零新依赖",
  );
  // 只查真实写操作，注释里提到 status 不算违规
  assert.ok(
    !/\bUPDATE\b|Order\.update|order\.status\s*=/.test(src),
    "凭证服务不得写订单状态",
  );
  assert.ok(src.includes("timingSafeEqual"));
  assert.ok(src.includes("TTL_SECONDS = 7 * 24 * 3600"));
  const pkg = require("../backend/package.json");
  assert.ok(
    !pkg.dependencies.multer && !pkg.dependencies.busboy,
    "package.json 不得新增 multipart 依赖",
  );
});
