// backend/utils/platformCrypto.js
/**
 * 第三方派单平台 API 凭据落库加密（灰度）
 *
 * 遗留项①：原 third_party_platforms.api_key / api_secret 明文，只靠
 * 「一次性展示 + 不回显 + 不进日志」约束。对标 wuliu-saas
 * backend/utils/apiKeyCrypto.js + configEncryption.js 的 hash + 密文 + 前缀三件套：
 *   · api_key_hash   SHA-256(明文 Key) → 鉴权查找（不可逆，库泄露还原不出 Key）
 *   · api_key_prefix 明文前 20 位     → 列表/展示
 *   · api_key        enc:v2: 密文     → 需回读完整值时解密（本链路不需要）
 *   · api_secret     enc:v2: 密文     → 运行时解密后供 HMAC 签名/验签（下游零改动）
 *
 * 格式与 wuliu-saas configEncryption 完全一致：AES-256-GCM + HKDF-SHA256，
 * 密文 `enc:v2:` + base64(iv|tag|ct)，fail-closed（加密/解密失败一律抛错，
 * 绝不把明文当密文、也绝不把密文当明文交出去）。域分隔标签不同，避免跨仓库密钥复用。
 *
 * 灰度纪律（不与 SaaS 侧 webhook_configs 强绑定，单仓可先上）：
 *   · 读永远双兼容：findByApiKey 先按 api_key_hash 查，查不到回落 api_key 明文直查；
 *     模型层把密文 secret 解密成明文，下游 HMAC 口径不变 → 跨仓库签名链路不断。
 *   · 写由 XIAOYI_PLATFORM_ENCRYPTION_KEY 决定：配置了密钥才加密，没配置仍写明文；
 *     设 XIAOYI_PLATFORM_ENCRYPT_WRITE=0 可一键回退到明文写入（回滚开关）。
 *   · 存量行由 scripts/backfill-platform-credentials.js --apply 幂等回填。
 *
 * 纪律：不打印密钥、不打印 PII；密钥缺失不静默降级为「假加密」。
 */
'use strict';

const crypto = require('crypto');

const PREFIX_V2 = 'enc:v2:';
const IV_LEN = 12;
const TAG_LEN = 16;
const PREFIX_LEN = 20;
const HKDF_INFO = 'xiaoyi-platform-credentials-v2';
const ENV_KEY = 'XIAOYI_PLATFORM_ENCRYPTION_KEY';

function getKey() {
  const secret = process.env[ENV_KEY] || process.env.CONFIG_ENCRYPTION_KEY;
  if (!secret || String(secret).length < 16) {
    throw new Error('XIAOYI_PLATFORM_ENCRYPTION_KEY 未设置或过短（≥16 字符）');
  }
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret), 'utf8'), Buffer.alloc(0), HKDF_INFO, 32));
}

/** 灰度开关：未配置密钥 → 不加密（保持明文写入），绝不落「假密文」 */
function isEncryptionEnabled() {
  const secret = process.env[ENV_KEY] || process.env.CONFIG_ENCRYPTION_KEY;
  return !!secret && String(secret).length >= 16 && process.env.XIAOYI_PLATFORM_ENCRYPT_WRITE !== '0';
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX_V2);
}

function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return '';
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return PREFIX_V2 + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

/** 非密文（历史明文）原样返回；密文篡改/密钥不匹配抛错（fail-closed） */
function decrypt(value) {
  if (value === null || value === undefined || value === '') return '';
  const s = String(value);
  if (!isEncrypted(s)) return s;
  const buf = Buffer.from(s.slice(PREFIX_V2.length), 'base64');
  if (buf.length <= IV_LEN + TAG_LEN) throw new Error('PLATFORM_DECRYPT_FAILED: 密文长度异常');
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), buf.subarray(0, IV_LEN), { authTagLength: TAG_LEN });
  decipher.setAuthTag(buf.subarray(IV_LEN, IV_LEN + TAG_LEN));
  return Buffer.concat([decipher.update(buf.subarray(IV_LEN + TAG_LEN)), decipher.final()]).toString('utf8');
}

/** SHA-256(明文 Key) → 64 位 hex，用于鉴权查找 */
function hashApiKey(plain) {
  if (!plain) return null;
  return crypto.createHash('sha256').update(String(plain), 'utf8').digest('hex');
}

/** 一次性算出写入所需的四个值（按灰度开关决定是否加密） */
function prepareCredentialFields(pair) {
  const apiKey = String(pair.apiKey);
  const apiSecret = String(pair.apiSecret);
  const on = isEncryptionEnabled();
  return {
    api_key: on ? encrypt(apiKey) : apiKey,
    api_key_hash: hashApiKey(apiKey),
    api_key_prefix: apiKey.substring(0, PREFIX_LEN),
    api_secret: on ? encrypt(apiSecret) : apiSecret,
  };
}

/** 解密平台行的 secret 字段供下游 HMAC 使用；api_key 不解密（鉴权不依赖明文 Key） */
function decryptPlatformRow(row) {
  if (!row) return row;
  const out = { ...row };
  for (const field of ['api_secret', 'api_secret_next']) {
    if (out[field]) out[field] = decrypt(out[field]);
  }
  return out;
}

module.exports = {
  encrypt,
  decrypt,
  isEncrypted,
  isEncryptionEnabled,
  hashApiKey,
  prepareCredentialFields,
  decryptPlatformRow,
  PREFIX_V2,
  PREFIX_LEN,
  ENV_KEY,
};
