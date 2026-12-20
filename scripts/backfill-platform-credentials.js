#!/usr/bin/env node
/**
 * 第三方派单平台 API 凭据落库加密：存量明文回填（幂等、灰度）
 *
 * 前置：先执行 scripts/migrations/015_platform_credential_encryption.sql 加列；
 *       配置 XIAOYI_PLATFORM_ENCRYPTION_KEY（≥16 字符）后方可回填。
 *
 * 用法：
 *   node scripts/backfill-platform-credentials.js                 # 默认 dry-run，只打印计划
 *   node scripts/backfill-platform-credentials.js --apply        # 实际写入
 *   node scripts/backfill-platform-credentials.js --verify       # 只读校验一致性
 *
 * 纪律：
 *   · 默认 dry-run，必须显式 --apply；可重复执行（已加密且 hash 一致的行跳过）。
 *   · 只打印 id/code/status 与结果，绝不打印明文 Key / Secret / 密文。
 *   · 解密失败（密钥不匹配或密文被篡改）立即 fail-closed 中止，不做半截写入。
 *   · 回填不改 status / 金额 / 回调地址，跨仓库 HMAC 密钥明文值保持不变
 *     （模型层 decryptPlatformRow 会把密文解回同一明文），链路不断。
 */
'use strict';

const path = require('path');

function load(name) {
  try {
    return require(name);
  } catch (e) {
    return require(path.join(__dirname, '..', 'backend', 'node_modules', name));
  }
}

const mysql = load('mysql2/promise');
try {
  load('dotenv').config({ path: path.join(__dirname, '..', 'backend', '.env') });
} catch (e) {
  // 生产可能已 source .env
}
const Crypto = require('../backend/utils/platformCrypto');

const APPLY = process.argv.includes('--apply');
const VERIFY = process.argv.includes('--verify');

async function main() {
  if (!Crypto.isEncryptionEnabled()) {
    console.error('FAIL 未配置 XIAOYI_PLATFORM_ENCRYPTION_KEY（≥16 字符）或写开关被关闭，拒绝回填');
    process.exit(1);
  }
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'xiaoyi_banyun',
    charset: 'utf8mb4',
  });
  const result = { total: 0, converted: 0, skipped: 0, pending: 0, errors: [] };
  try {
    const [rows] = await conn.execute(
      `SELECT id, code, status, api_key, api_key_hash, api_secret, api_secret_next
       FROM third_party_platforms ORDER BY id ASC`
    );
    result.total = rows.length;
    for (const row of rows) {
      // 入驻待审批占位行（PENDING_...）不是真实凭据，不加密、不生成 hash
      if (Number(row.status) === 0 || /^PENDING_/.test(String(row.api_key || ''))) {
        result.pending += 1;
        continue;
      }
      const id = Number(row.id);
      const plainKey = Crypto.isEncrypted(row.api_key) ? Crypto.decrypt(row.api_key) : String(row.api_key || '');
      const plainSecret = Crypto.isEncrypted(row.api_secret) ? Crypto.decrypt(row.api_secret) : String(row.api_secret || '');
      const hash = Crypto.hashApiKey(plainKey);
      const encKey = Crypto.encrypt(plainKey);
      const encSecret = Crypto.encrypt(plainSecret);
      const encNext = row.api_secret_next
        ? Crypto.encrypt(Crypto.isEncrypted(row.api_secret_next) ? Crypto.decrypt(row.api_secret_next) : String(row.api_secret_next))
        : row.api_secret_next;
      const alreadyDone =
        Crypto.isEncrypted(row.api_key) &&
        Crypto.isEncrypted(row.api_secret) &&
        row.api_key_hash === hash;
      if (alreadyDone) {
        result.skipped += 1;
        console.log(`SKIP  id=${id} code=${row.code} 已加密且 hash 一致`);
        continue;
      }
      // --verify：不写，只把「应回填却未回填」报出来
      if (VERIFY) {
        result.errors.push(`id=${id} code=${row.code} 未完成加密回填`);
        console.log(`FAIL  id=${id} code=${row.code} 未完成加密回填`);
        continue;
      }
      console.log(`${APPLY ? 'APPLY' : 'PLAN '} id=${id} code=${row.code} status=${row.status} → enc:v2 + hash`);
      if (APPLY) {
        await conn.execute(
          `UPDATE third_party_platforms
           SET api_key = ?, api_key_hash = ?, api_key_prefix = ?, api_secret = ?, api_secret_next = ?
           WHERE id = ?`,
          [encKey, hash, plainKey.substring(0, Crypto.PREFIX_LEN), encSecret, encNext, id]
        );
        result.converted += 1;
      }
    }
  } finally {
    await conn.end();
  }
  console.log(JSON.stringify({ mode: VERIFY ? 'verify' : (APPLY ? 'apply' : 'dry-run'), ...result }));
  if (result.errors.length) process.exit(1);
}

main().catch(e => {
  console.error('FAIL 回填中止（fail-closed）:', e.message);
  process.exit(1);
});
