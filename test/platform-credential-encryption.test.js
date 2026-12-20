/**
 * test/platform-credential-encryption.test.js
 * 遗留项①：API 凭据落库加密灰度（hash + 密文 + 前缀，读双兼容、写可回滚）
 *
 * 判据：
 *   · 无密钥 → 明文写入（不落假密文）；有密钥 → enc:v2 密文 + 不可逆 hash + 前缀
 *   · 密文篡改/密钥不匹配 → fail-closed 抛错，绝不把密文当明文
 *   · findByApiKey 先 hash 查、查不到回落明文直查；模型层把 secret 解回明文（跨仓库 HMAC 不断链）
 *   · 入驻激活写 4 个字段，响应一次性返回明文，DB 不含明文
 *   · 静态：回填脚本默认 dry-run、不打印密钥；迁移幂等
 *
 * 运行：node --test test/platform-credential-encryption.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const Crypto = require('../backend/utils/platformCrypto');
const Credentials = require('../backend/utils/platformCredentials');

const KEY = 'unit-test-encryption-key-0123456789';
const saved = {};
function env(patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
function restore() {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
async function withKey(fn, extra = {}) {
  env({ [Crypto.ENV_KEY]: KEY, XIAOYI_PLATFORM_ENCRYPT_WRITE: undefined, ...extra });
  try { return await fn(); } finally { restore(); }
}

// ── 工具层 ────────────────────────────────────────────────────────
test('无密钥：灰度关闭，prepareCredentialFields 写明文但仍有 hash/前缀', async () => {
  await withKey(() => {
    env({ [Crypto.ENV_KEY]: undefined });
    assert.strictEqual(Crypto.isEncryptionEnabled(), false);
    const pair = Credentials.generatePair();
    const f = Crypto.prepareCredentialFields(pair);
    assert.strictEqual(f.api_key, pair.apiKey);
    assert.strictEqual(f.api_secret, pair.apiSecret);
    assert.strictEqual(f.api_key_hash, crypto.createHash('sha256').update(pair.apiKey).digest('hex'));
    assert.strictEqual(f.api_key_prefix, pair.apiKey.substring(0, 20));
  });
});

test('有密钥：enc:v2 密文 + 不可逆 hash，decrypt 还原同一明文', async () => {
  await withKey(() => {
    assert.strictEqual(Crypto.isEncryptionEnabled(), true);
    const pair = Credentials.generatePair();
    const f = Crypto.prepareCredentialFields(pair);
    assert.ok(Crypto.isEncrypted(f.api_key));
    assert.ok(Crypto.isEncrypted(f.api_secret));
    assert.strictEqual(Crypto.decrypt(f.api_key), pair.apiKey);
    assert.strictEqual(Crypto.decrypt(f.api_secret), pair.apiSecret);
    assert.strictEqual(f.api_key_hash, Crypto.hashApiKey(pair.apiKey));
    assert.notStrictEqual(f.api_key_hash, pair.apiKey);
    // 同一明文两次加密不同（随机 IV），但解密结果一致
    assert.notStrictEqual(Crypto.encrypt(pair.apiKey), f.api_key);
  });
});

test('fail-closed：篡改密文、换密钥、超短密钥都抛错，不静默返回原串', async () => {
  await withKey(() => {
    const enc = Crypto.encrypt('secret-value');
    const tampered = enc.slice(0, -8) + 'AAAAAAAA';
    assert.throws(() => Crypto.decrypt(tampered), /PLATFORM_DECRYPT_FAILED|auth|final/);
    env({ [Crypto.ENV_KEY]: 'another-encryption-key-0123456789' });
    assert.throws(() => Crypto.decrypt(enc), /PLATFORM_DECRYPT_FAILED|auth|final/);
    env({ [Crypto.ENV_KEY]: 'short' });
    assert.strictEqual(Crypto.isEncryptionEnabled(), false);
    assert.throws(() => Crypto.encrypt('x'), /未设置或过短/);
  });
});

test('写开关 XIAOYI_PLATFORM_ENCRYPT_WRITE=0 可一键回退明文写入', async () => {
  await withKey(() => {
    env({ XIAOYI_PLATFORM_ENCRYPT_WRITE: '0' });
    assert.strictEqual(Crypto.isEncryptionEnabled(), false);
    const pair = Credentials.generatePair();
    const f = Crypto.prepareCredentialFields(pair);
    assert.strictEqual(f.api_key, pair.apiKey);
    assert.strictEqual(f.api_secret, pair.apiSecret);
    assert.ok(f.api_key_hash);
  });
});

test('decryptPlatformRow 只解 secret/secret_next，api_key 保持密文不进内存', async () => {
  await withKey(() => {
    const pair = Credentials.generatePair();
    const f = Crypto.prepareCredentialFields(pair);
    const row = Crypto.decryptPlatformRow({ id: 1, ...f, api_secret_next: Crypto.encrypt('next-secret') });
    assert.strictEqual(row.api_secret, pair.apiSecret);
    assert.strictEqual(row.api_secret_next, 'next-secret');
    assert.strictEqual(row.api_key, f.api_key, 'api_key 不应被解密');
    assert.strictEqual(row.api_key_hash, f.api_key_hash);
  });
});

// ── 模型层：鉴权双读 ──────────────────────────────────────────────
const tenantPath = require.resolve('../backend/middleware/tenant');
let executed = [];
let hashRows = [];
let plainRows = [];
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: {
    getTenantConnection: () => ({
      getConnection: async () => ({
        execute: async (sql, params) => {
          executed.push({ sql, params });
          if (sql.startsWith('INSERT')) return [{ insertId: 99 }, []];
          return [sql.includes('api_key_hash = ?') ? hashRows : plainRows, []];
        },
        release() {},
      }),
    }),
    tenantMiddleware: (req, res, next) => next(),
  },
};
const ThirdPartyPlatform = require('../backend/models/ThirdPartyPlatform');

function resetDb() { executed = []; hashRows = []; plainRows = []; }

test('findByApiKey：hash 命中即返回，不下探明文查询；secret 解回明文', async () => {
  await withKey(async () => {
    resetDb();
    const pair = Credentials.generatePair();
    const f = Crypto.prepareCredentialFields(pair);
    hashRows = [{ id: 7, code: 'tp_a', status: 1, ...f, owner_tenant_id: 3 }];
    const p = await ThirdPartyPlatform.findByApiKey(pair.apiKey);
    assert.strictEqual(executed.length, 1);
    assert.match(executed[0].sql, /api_key_hash = \?/);
    assert.deepStrictEqual(executed[0].params, [f.api_key_hash]);
    assert.strictEqual(p.api_secret, pair.apiSecret, '下游 HMAC 拿到的必须是明文');
    assert.strictEqual(p.owner_tenant_id, 3);
    assert.strictEqual(p.api_key_hash, f.api_key_hash);
  });
});

test('findByApiKey：hash 未命中回落 api_key 明文直查（存量未回填行不中断）', async () => {
  await withKey(async () => {
    resetDb();
    const pair = Credentials.generatePair();
    hashRows = [];
    plainRows = [{ id: 8, code: 'legacy', status: 1, api_key: pair.apiKey, api_key_hash: null,
      api_key_prefix: null, api_secret: pair.apiSecret, owner_tenant_id: 1 }];
    const p = await ThirdPartyPlatform.findByApiKey(pair.apiKey);
    assert.strictEqual(executed.length, 2);
    assert.match(executed[1].sql, /WHERE api_key = \?/);
    assert.deepStrictEqual(executed[1].params, [pair.apiKey]);
    assert.strictEqual(p.api_secret, pair.apiSecret);
    assert.strictEqual(p.code, 'legacy');
  });
});

test('findByApiKey：找不到返回 null；status=0 由 SQL 条件排除', async () => {
  await withKey(async () => {
    resetDb();
    hashRows = []; plainRows = [];
    assert.strictEqual(await ThirdPartyPlatform.findByApiKey('xy_missing'), null);
    assert.match(executed[0].sql, /status IN \(1, 2\)/);
  });
});

test('create：走同一灰度口径，写入密文 + hash + 前缀', async () => {
  await withKey(async () => {
    resetDb();
    const pair = Credentials.generatePair();
    const id = await ThirdPartyPlatform.create({ name: 'A', code: 'tp_a', api_key: pair.apiKey, api_secret: pair.apiSecret });
    assert.strictEqual(id, 99);
    const ins = executed.find(e => e.sql.startsWith('INSERT'));
    assert.match(ins.sql, /api_key_hash/);
    assert.match(ins.sql, /api_key_prefix/);
    assert.ok(Crypto.isEncrypted(ins.params[2]));
    assert.strictEqual(ins.params[3], Crypto.hashApiKey(pair.apiKey));
    assert.ok(Crypto.isEncrypted(ins.params[5]));
  });
});

// ── 入驻服务：激活写加密凭据，响应一次性返回明文 ──────────────────
const Onboarding = require('../backend/services/PlatformOnboardingService');

test('activatePlatform：写 4 字段（密文/hash/前缀/密文 secret），响应明文凭据', async () => {
  await withKey(async () => {
    const updates = [];
    const connection = {
      execute: async (sql, params) => {
        if (sql.startsWith('UPDATE')) updates.push({ sql, params });
        return sql.startsWith('SELECT')
          ? [[{ id: 5, code: 'tp_new', status: 0, api_key: 'PENDING_TN1' }], []]
          : [{ affectedRows: 1 }, []];
      },
    };
    const r = await Onboarding.activatePlatform(connection, 1);
    assert.strictEqual(r.ok, true);
    assert.ok(r.credentials.api_key.startsWith('xy_'));
    assert.equal(r.credentials.api_secret.length, 64);
    assert.equal(updates.length, 1);
    assert.match(updates[0].sql, /api_key_hash = \?/);
    assert.match(updates[0].sql, /api_key_prefix = \?/);
    const [apiKey, hash, prefix, apiSecret, id] = updates[0].params;
    assert.ok(Crypto.isEncrypted(apiKey));
    assert.ok(Crypto.isEncrypted(apiSecret));
    assert.strictEqual(hash, Crypto.hashApiKey(r.credentials.api_key));
    assert.strictEqual(prefix, r.credentials.api_key.substring(0, 20));
    assert.strictEqual(Crypto.decrypt(apiSecret), r.credentials.api_secret);
    assert.strictEqual(id, 5);
    assert.notStrictEqual(apiKey, r.credentials.api_key, 'DB 不得留明文 Key');
  });
});

test('activatePlatform：已激活不重复生成密钥（防重复审批重置凭据）', async () => {
  await withKey(async () => {
    const connection = {
      execute: async (sql, params) => sql.startsWith('SELECT')
        ? [[{ id: 5, code: 'tp_new', status: 1, api_key: 'xy_existing' }], []]
        : [{ affectedRows: 1 }, []],
    };
    const r = await Onboarding.activatePlatform(connection, 1);
    assert.strictEqual(r.credentials, null);
  });
});

// ── 静态闸门 ──────────────────────────────────────────────────────
test('静态：模型双读、迁移幂等、回填默认 dry-run 且不打印密钥', () => {
  const model = fs.readFileSync(path.join(root, 'backend/models/ThirdPartyPlatform.js'), 'utf8');
  assert.match(model, /api_key_hash = \?/);
  assert.match(model, /WHERE api_key = \?/);
  assert.match(model, /Crypto\.decryptPlatformRow/);
  const migration = fs.readFileSync(path.join(root, 'scripts/migrations/015_platform_credential_encryption.sql'), 'utf8');
  assert.match(migration, /information_schema/);
  assert.match(migration, /VARCHAR\(255\)/);
  assert.match(migration, /uk_api_key_hash/);
  assert.match(migration, /COLLATE/);
  // 生产回归（2026-12-20）：MySQL 8 要求 CHARACTER SET / COLLATE 紧跟列类型，
  // 放在 COMMENT 之后会报 ERROR 1064，015 首次上线即被真实执行抓到。
  const alterLines = migration.split('\n').filter(l => l.includes("CONCAT('ALTER TABLE"));
  assert.ok(alterLines.length >= 5, '015 至少 5 条 ALTER（扩列/加列/加列/对齐/对齐）');
  for (const line of alterLines) {
    assert.match(line, /VARCHAR\(\d+\) CHARACTER SET ', @target_charset, ' COLLATE '/,
      `ALTER 的字符集必须紧跟类型: ${line.trim()}`);
    assert.doesNotMatch(line, /COMMENT[^\n]*CHARACTER SET/,
      `COMMENT 之后不得再出现 CHARACTER SET: ${line.trim()}`);
  }
  const backfill = fs.readFileSync(path.join(root, 'scripts/backfill-platform-credentials.js'), 'utf8');
  assert.match(backfill, /process\.argv\.includes\('--apply'\)/);
  assert.match(backfill, /isEncryptionEnabled/);
  assert.match(backfill, /绝不打印明文 Key/);
  const schema = fs.readFileSync(path.join(root, 'docs/database/schema.sql'), 'utf8');
  assert.match(schema, /api_key_hash VARCHAR\(64\)/);
  assert.match(schema, /UNIQUE INDEX uk_api_key_hash/);
  // 直查 SQL 的服务必须显式解密，否则密文被当 HMAC 密钥 → 回执 401 断链
  const notifier = fs.readFileSync(path.join(root, 'backend/services/webhook/SaasPayoutNotifier.js'), 'utf8');
  assert.match(notifier, /Crypto\.decryptPlatformRow/);
  const self = fs.readFileSync(path.join(root, 'backend/services/PlatformSelfService.js'), 'utf8');
  assert.match(self, /'api_key_hash'/);
  assert.match(self, /'api_key_prefix'/);
});
