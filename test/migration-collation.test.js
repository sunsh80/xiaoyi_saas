/**
 * test/migration-collation.test.js
 * 生产部署回归（2026-12-20）：007/010/012 只写 DEFAULT CHARSET=utf8mb4 未写 COLLATE，
 * MySQL 8 取 collation_server 的 0900_ai_ci，与库默认 utf8mb4_unicode_ci 的历史表
 * 跨表 JOIN 报 1267，T5 风控扫描器失效。修法：建表脚本显式 COLLATE + 014 对齐存量。
 * 运行：node --test test/migration-collation.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'scripts', 'migrations');
const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');

const TABLES = [
  'wechat_mch_transfer_config', 'payout_obligations', 'payout_orders',
  'payout_audit', 'payout_authorizations', 'mch_bindings', 'rescue_claims',
];

test('007/010/012 所有建表语句都显式声明与基线一致的 COLLATE', () => {
  for (const name of ['007_create_payout_ledger.sql', '010_payout_authorizations.sql', '012_third_party_dispatch.sql']) {
    const src = read(name);
    const charsetLines = src.split('\n').filter((l) => l.includes('DEFAULT CHARSET=utf8mb4'));
    assert.ok(charsetLines.length > 0, `${name} 应含建表 charset 声明`);
    for (const line of charsetLines) {
      assert.match(line, /COLLATE=utf8mb4_unicode_ci/, `${name} 建表必须显式 COLLATE`);
    }
    assert.doesNotMatch(src, /DEFAULT CHARSET=utf8mb4 COMMENT=/, `${name} 不能残留无 COLLATE 的建表语句`);
  }
});

test('014 动态跟随库默认 collation，不硬编码目标', () => {
  const src = read('014_collation_alignment.sql');
  assert.match(src, /information_schema\.SCHEMATA/);
  assert.match(src, /@target_collation/);
  assert.match(src, /@target_charset/);
  assert.doesNotMatch(src, /COLLATE utf8mb4_unicode_ci/, '不得硬编码目标 collation（本地库默认 0900 会反向漂移）');
});

test('014 覆盖全部 7 张漂移表且幂等', () => {
  const src = read('014_collation_alignment.sql');
  for (const t of TABLES) {
    assert.ok(src.includes(`TABLE_NAME = '${t}'`), `014 必须判定 ${t}`);
    assert.ok(src.includes(`CONCAT('ALTER TABLE ${t} CONVERT TO CHARACTER SET `), `014 必须转换 ${t}`);
  }
  assert.strictEqual((src.match(/PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;/g) || []).length, 7);
  assert.match(src, /TABLE_COLLATION <> @target_collation/, '必须按 collation 判定以保幂等');
});
