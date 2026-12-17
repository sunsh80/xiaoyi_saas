// backend/controllers/EvidenceController.js
/**
 * T10/T11 装卸凭证上传与读取。
 * 上传走工人 JWT（tenantMiddleware），读取靠 HMAC 签名 URL 自带凭证（需豁免租户中间件）。
 */
"use strict";

const EvidenceService = require("../services/EvidenceService");

class EvidenceController {
  /** POST /api/v1/evidence/upload  body: { image: 'data:image/jpeg;base64,...' | base64, mime? } */
  static async upload(req, res) {
    try {
      const body = req.body || {};
      let b64 = typeof body.image === "string" ? body.image : "";
      const dataUri = /^data:(image\/[a-z]+);base64,(.+)$/i.exec(b64);
      let mime = body.mime;
      if (dataUri) {
        mime = mime || dataUri[1];
        b64 = dataUri[2];
      }
      const userId =
        req.user && req.user.userId != null ? Number(req.user.userId) : null;
      const r = EvidenceService.storeEvidence({ userId, base64: b64, mime });
      if (!r.ok) {
        return res.status(400).json({ success: false, error: r.code });
      }
      return res.json({
        success: true,
        data: { url: r.url, expires_at: r.expiresAt },
      });
    } catch (err) {
      console.error("EvidenceController.upload error:", err && err.message);
      return res.status(500).json({ success: false, error: "INTERNAL_ERROR" });
    }
  }

  /** GET /api/v1/evidence/:token  — 签名即凭证，7 天过期 */
  static serve(req, res) {
    const r = EvidenceService.resolveEvidence(req.params.token);
    if (!r.ok) {
      return res.status(404).json({ success: false, error: r.code });
    }
    res.set("Content-Type", r.contentType);
    res.set("Cache-Control", "private, max-age=604800");
    res.set("X-Content-Type-Options", "nosniff");
    return res.send(r.buffer);
  }
}

module.exports = EvidenceController;
