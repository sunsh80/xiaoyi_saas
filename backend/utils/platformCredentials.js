// backend/utils/platformCredentials.js
/**
 * T6.2 派单方 API 凭据生成。
 *
 * 选型（GitHub 核实 + 同生态既有实现）：
 *   · 生成用 Node 标准库 crypto.randomBytes（CSPRNG），不引 uuid/nanoid 等依赖；
 *     开源检索中 randomBytes 是通行做法（如 keenlabs/KeenClient-Node 用它派生密钥）。
 *   · 落库口径对标 wuliu-saas `backend/utils/apiKeyCrypto.js`（key_hash / key_prefix /
 *     密文三件套），已由 `utils/platformCrypto.js` + 迁移 015 落地为**灰度**：
 *     配置了 XIAOYI_PLATFORM_ENCRYPTION_KEY 才写密文，读永远双兼容（hash 优先、
 *     明文回落），模型层把密文 secret 解密回同一明文，跨仓库 HMAC 口径不变。
 *   · 审批响应仍一次性展示 + 之后不回显、不进日志、不落审计（不变的纪律）。
 *
 * 纪律：只用标准库、密钥不硬编码、不打印、不写日志、不进 payload。
 */
'use strict';

const crypto = require('crypto');

const KEY_PREFIX = 'xy_';

function generateApiKey() {
  return `${KEY_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
}

function generateApiSecret() {
  return crypto.randomBytes(32).toString('hex');
}

function generatePair() {
  return { apiKey: generateApiKey(), apiSecret: generateApiSecret() };
}

module.exports = { generateApiKey, generateApiSecret, generatePair, KEY_PREFIX };
