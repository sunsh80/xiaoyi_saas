// backend/services/EvidenceService.js
/**
 * T10/T11 装卸作业凭证（小蚁工人端 → SaaS evidence_urls）
 *
 * 设计（2026-12-18，第一性原理）：
 *   用户要求复用 WMS 司机端确收。核实后边界如下：
 *     · WMS `takeEvidencePhoto`/`scanEvidenceQR` 的**交互模式**可复用
 *       （wx.chooseMedia / wx.scanCode）；
 *     · WMS 上传端点 `/wms/api/v1/upload` 带 WMS 专属 token，小蚁工人无 WMS 身份，不可用；
 *       且它返回裸 `/static/uploads/...`，不满足「凭证 URL token 化带过期」纪律。
 *     · SaaS `/api/tenant-web/upload` 走租户 session，小蚁工人同样没有。
 *   ⇒ 上传通道按小蚁自身鉴权适配：base64 走已有 `express.json({limit:'10mb'})`，
 *     落盘后返回 HMAC 签名 URL（带 exp），读取端点签名即凭证、零新依赖、零 nginx 改动。
 *
 * 选型（GitHub 核实）：expressjs/multer（MIT/2026-11-01 活跃）、mscdex/busboy
 * （MIT/2024-05-31 最后提交）都能解析 multipart，但要引新依赖 + 改 nginx 静态路由；
 * 压缩后照片几十 KB，base64 膨胀 33% 仍在 10mb 内，故零依赖方案成本更低。
 *
 * 纪律：
 *   · 只认图片真实 magic bytes，不信客户端 MIME/扩展名（防伪造 .html 落盘）；
 *   · 签名 URL 带 exp，7 天过期；密钥缺失 fail-closed；
 *   · 扫码原文不落盘，编码成 evidence://qrcode/<raw> scheme，随上报出去；
 *   · 不写订单 status、不碰钱。
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const EVIDENCE_DIR =
  process.env.EVIDENCE_DIR || path.join(__dirname, "..", "uploads", "evidence");
const MAX_BYTES = 2 * 1024 * 1024; // 压缩后 2MB 上限
const TTL_SECONDS = 7 * 24 * 3600;
const MAX_URL_LENGTH = 4096;
const MAX_EVIDENCE_COUNT = 9;

const MAGIC = {
  "image/jpeg": { bytes: [0xff, 0xd8, 0xff], ext: "jpg" },
  "image/png": {
    bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ext: "png",
  },
  "image/webp": { bytes: [0x52, 0x49, 0x46, 0x46], ext: "webp" },
};
const MIME_BY_EXT = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

const secret = () =>
  process.env.EVIDENCE_URL_SECRET || process.env.JWT_SECRET || null;

function sign(payload) {
  const s = secret();
  if (!s) return null;
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", s).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verify(token) {
  const s = secret();
  if (!s || typeof token !== "string" || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = crypto
    .createHmac("sha256", s)
    .update(parts[0])
    .digest("base64url");
  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!p.k || !MIME_BY_EXT[p.e]) return null;
    if (!(Number(p.exp) > Math.floor(Date.now() / 1000))) return null;
    return p;
  } catch (e) {
    return null;
  }
}

function sniff(buf) {
  for (const [mime, def] of Object.entries(MAGIC)) {
    if (def.bytes.every((v, i) => buf[i] === v)) return { mime, ext: def.ext };
  }
  return null;
}

/**
 * 存一张凭证照片，返回带过期的签名 URL。
 * @param {{userId:number|null, base64:string, mime?:string, now?:number}} p
 */
function storeEvidence(p = {}) {
  if (!secret()) return { ok: false, code: "NO_SECRET" };
  if (typeof p.base64 !== "string" || !p.base64)
    return { ok: false, code: "BAD_IMAGE" };
  // Node 的 Buffer.from(base64) 会静默忽略非法字符，脏输入必须显式拒绝。
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(p.base64))
    return { ok: false, code: "BAD_BASE64" };
  const buf = Buffer.from(p.base64, "base64");
  if (!(buf.length > 0 && buf.length <= MAX_BYTES))
    return { ok: false, code: "BAD_SIZE" };
  const hit = sniff(buf);
  if (!hit) return { ok: false, code: "BAD_MIME" };
  if (p.mime && p.mime !== hit.mime)
    return { ok: false, code: "MIME_MISMATCH" };
  const key = crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE_DIR, `${key}.${hit.ext}`), buf, {
    mode: 0o600,
  });
  const exp = (Number(p.now) || Math.floor(Date.now() / 1000)) + TTL_SECONDS;
  const token = sign({
    k: key,
    e: hit.ext,
    u: p.userId == null ? null : p.userId,
    exp,
  });
  return {
    ok: true,
    url: `/api/v1/evidence/${token}`,
    contentType: hit.mime,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/** 校验签名并读回图片；签名即凭证，不查登录态。 */
function resolveEvidence(token) {
  const p = verify(token);
  if (!p) return { ok: false, code: "INVALID_TOKEN" };
  const file = path.join(EVIDENCE_DIR, `${p.k}.${p.e}`);
  try {
    return {
      ok: true,
      buffer: fs.readFileSync(file),
      contentType: MIME_BY_EXT[p.e],
    };
  } catch (e) {
    return { ok: false, code: "FILE_NOT_FOUND" };
  }
}

/** 扫码原文 → scheme URL（不落盘、不上传，随 evidence_urls 上报）。 */
function scanEvidenceUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  return `evidence://qrcode/${encodeURIComponent(raw.trim().slice(0, 2000))}`;
}

/** 完单入参白名单：只收字符串、限长、最多 9 条。 */
function normalizeEvidenceUrls(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((x) => typeof x === "string" && x.length <= MAX_URL_LENGTH)
    .slice(0, MAX_EVIDENCE_COUNT);
}

module.exports = {
  EVIDENCE_DIR,
  MAX_BYTES,
  TTL_SECONDS,
  MAX_EVIDENCE_COUNT,
  sign,
  verify,
  storeEvidence,
  resolveEvidence,
  scanEvidenceUrl,
  normalizeEvidenceUrls,
};
