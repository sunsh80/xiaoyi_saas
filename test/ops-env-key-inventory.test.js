'use strict';

/**
 * 运维配置备份清单 / 密钥优先级漂移哨兵 判据（2026-12-20）
 *
 * 背景：SaaS `configEncryption.getKey()` 优先 `CONFIG_ENCRYPTION_KEY`、回落
 * `TMS_CREDENTIAL_ENCRYPTION_KEY`。2026-12-20 生产实证两键同时存在且**值不同**：
 * 用 `CONFIG_ENCRYPTION_KEY` 能解开 8.6 回填的 `enc:v2` 行，仅用回落别名则
 * `CONFIG_DECRYPT_FAILED`。若运维清单只登记回落别名，重建机器后会拿错密钥，
 * 导致 `webhook_configs.secret_key` 已加密行不可解、WMS 回调签名断链。
 *
 * 因此清单必须同时登记 6 键，并带「值不同 → 明确 WARN 实际生效者」的哨兵；
 * 哨兵只能比较值，绝不回显任何密钥值。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-production-env-keys.sh');
const SRC = fs.readFileSync(SCRIPT, 'utf8');

const REQUIRED_KEYS = [
  'XIAOYI_PLATFORM_ENCRYPTION_KEY',
  'XIAOYI_WEBHOOK_SIGN_V2',
  'XIAOYI_WEBHOOK_REQUIRE_V2',
  'WEBHOOK_CONFIG_ENCRYPT_WRITE',
  'CONFIG_ENCRYPTION_KEY',
  'TMS_CREDENTIAL_ENCRYPTION_KEY',
];

const XIAOYI_BASE = [
  'XIAOYI_PLATFORM_ENCRYPTION_KEY=FAKE_XY_KEY_do_not_print_0123456789',
  'XIAOYI_WEBHOOK_SIGN_V2=1',
].join('\n') + '\n';

function saasEnv(cfg, tms) {
  const lines = [
    'XIAOYI_WEBHOOK_REQUIRE_V2=1',
    'WEBHOOK_CONFIG_ENCRYPT_WRITE=1',
  ];
  if (cfg !== undefined) lines.push(`CONFIG_ENCRYPTION_KEY=${cfg}`);
  if (tms !== undefined) lines.push(`TMS_CREDENTIAL_ENCRYPTION_KEY=${tms}`);
  return lines.join('\n') + '\n';
}

function run(saasContent, xiaoyiContent = XIAOYI_BASE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-env-key-'));
  const xy = path.join(dir, 'xy.env');
  const saas = path.join(dir, 'saas.env');
  fs.writeFileSync(xy, xiaoyiContent, { mode: 0o600 });
  fs.writeFileSync(saas, saasContent, { mode: 0o600 });
  try {
    return execFileSync('bash', [SCRIPT], {
      env: { ...process.env, XIAOYI_ENV: xy, SAAS_ENV: saas },
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('① 静态闸门：清单登记全部 6 键（含实际生效主密钥 CONFIG_ENCRYPTION_KEY）', () => {
  for (const key of REQUIRED_KEYS) {
    assert.ok(SRC.includes(`|${key}|`), `清单必须登记 ${key}`);
  }
  assert.match(SRC, /OK \$\{#ENTRIES\[@\]\} 个配置键全部在清单内/);
  assert.match(SRC, /绝不回显|不回显、不落盘任何密钥值/);
});

test('② 静态闸门：必须含密钥优先级漂移哨兵与 WARN 文案', () => {
  assert.match(SRC, /"\$\{CFG_VAL\}" != "\$\{TMS_VAL\}"/);
  assert.match(SRC, /WARN 密钥优先级漂移/);
  assert.match(SRC, /实际依赖 CONFIG_ENCRYPTION_KEY/);
  assert.match(SRC, /仅备份回落别名会导致已加密行不可解/);
});

test('③ 行为：两键同设但值不同 → WARN 且绝不回显任何密钥值', () => {
  const cfg = 'FAKE_CFG_KEY_do_not_print_abcdefghijklmnop';
  const tms = 'FAKE_TMS_KEY_do_not_print_ponmlkjihgfedcba';
  const out = run(saasEnv(cfg, tms));
  assert.match(out, /WARN 密钥优先级漂移/);
  assert.match(out, /OK 6 个配置键全部在清单内/);
  assert.doesNotMatch(out, /FAKE_/);
  // 键名可打印，值不可打印
  assert.match(out, /CONFIG_ENCRYPTION_KEY/);
});

test('④ 行为：两键同值 → 判定无漂移', () => {
  const same = 'FAKE_SAME_KEY_do_not_print_abcdefghijkl';
  const out = run(saasEnv(same, same));
  assert.match(out, /OK\s+密钥优先级无漂移/);
  assert.doesNotMatch(out, /WARN 密钥优先级漂移/);
  assert.doesNotMatch(out, /FAKE_/);
});

test('⑤ 行为：仅回落别名 → 清单判 FAIL，同时哨兵 WARN 该值才是生效密钥且不回显值', () => {
  // 该场景 CONFIG_ENCRYPTION_KEY 缺失，清单判据必然 FAIL(exit 1)；
  // 但哨兵仍应给出正确指引，且 stdout/stderr 都不得出现假密钥值。
  assert.throws(
    () => run(saasEnv(undefined, 'FAKE_TMS_ONLY_KEY_do_not_print_abcdef')),
    (err) => {
      const all = String(err.stdout) + String(err.stderr);
      return err.status === 1 && /未设 CONFIG_ENCRYPTION_KEY/.test(all) && !/FAKE_/.test(all);
    }
  );
});

test('⑥ 行为：缺键 → FAIL 且退出码 1', () => {
  assert.throws(
    () => run('XIAOYI_WEBHOOK_REQUIRE_V2=1\n'),
    (err) => err.status === 1 && /存在缺失键/.test(String(err.stderr))
  );
});
