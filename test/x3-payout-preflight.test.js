'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'x3-payout-preflight.js');
const SRC = fs.readFileSync(SCRIPT, 'utf8');

function run(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.error, undefined, `spawn failed: ${r.error && r.error.message}`);
  return { rc: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}
const failedIds = out => (out.match(/^FAIL\s+(C\d+|M\d+)/gm) || []).map(s => s.split(/\s+/)[1]);

test('P1 正常态：自动判据全 PASS，三条 MANUAL 未 ack ⇒ 不可开窗', () => {
  const { rc, out } = run('--stub');
  assert.equal(rc, 1);
  assert.match(out, /READY=false \| 自动 FAIL=0 \| 待确认 MANUAL=3/);
  assert.deepEqual(failedIds(out), []);
  assert.match(out, /⛔ 不可开窗：0 项自动判据失败 \/ 3 项外部动作待人工确认/);
});

test('P2 各脏数据 case 精确命中对应自动判据', () => {
  const cases = [
    ['no-config', ['C1', 'C2', 'C4', 'C5', 'C6']],
    ['missing-cert', ['C2']],
    ['no-v3key', ['C3']],
    ['local-notify', ['C4']],
    ['real-switch-on', ['C5']],
    ['bad-appid', ['C6']],
    ['inflight-dirty', ['C7']],
    ['unknown-case', ['C8']],
    ['auth-table-missing', ['C9']],
  ];
  for (const [caseName, expected] of cases) {
    const { rc, out } = run('--stub', `--stub-case=${caseName}`);
    assert.equal(rc, 1, caseName);
    assert.deepEqual(failedIds(out), expected, caseName);
  }
});

test('P3 --json 结构：9 条 auto + 3 条 manual，blockers 含 flag', () => {
  const { rc, out } = run('--stub', '--json');
  assert.equal(rc, 1);
  const j = JSON.parse(out);
  assert.equal(j.ready, false);
  assert.equal(j.checks.filter(c => c.level === 'auto').length, 9);
  assert.equal(j.checks.filter(c => c.level === 'manual').length, 3);
  assert.equal(j.blockers.length, 3);
  assert.deepEqual(j.blockers.map(b => b.flag), [
    '--ack-appid-binding', '--ack-authorization', '--ack-small-verification',
  ]);
  assert.equal(j.context.mode, 'stub:ok');
  assert.equal(j.context.forOpen, false);
});

test('P4 三项 ack 齐备 ⇒ ready=true rc=0；缺一项仍 false', () => {
  const all = ['--stub', '--ack-appid-binding', '--ack-authorization', '--ack-small-verification'];
  const ok = run(...all);
  assert.equal(ok.rc, 0);
  assert.match(ok.out, /READY=true \| 自动 FAIL=0 \| 待确认 MANUAL=0/);
  assert.match(ok.out, /✅ 可进入开窗 SOP/);

  const partial = run('--stub', '--ack-appid-binding', '--ack-authorization');
  assert.equal(partial.rc, 1);
  assert.match(partial.out, /待确认 MANUAL=1/);
  assert.match(partial.out, /M3 ④ 真实工人收款人 \+ 小额验证 → 需 --ack-small-verification/);
});

test('P5 --for-open 反转 C5 并要求生效授权；真实开窗态 + 三项 ack ⇒ ready', () => {
  const blocked = run('--stub', '--for-open');
  assert.deepEqual(failedIds(blocked.out), ['C5', 'C9']);
  assert.match(blocked.out, /双开关已开启（开窗模式）/);
  assert.match(blocked.out, /C9 .*forOpen要求>=1/);

  const opened = run('--stub', '--stub-case=real-switch-on', '--for-open',
    '--ack-appid-binding', '--ack-authorization', '--ack-small-verification');
  assert.equal(opened.rc, 0);
  assert.match(opened.out, /READY=true/);
  assert.match(opened.out, /XIAOYI_PAYOUT_REAL=true dry_run=0/);
});

test('P6 --brand 过滤与 MANUAL 明细口径', () => {
  const { rc, out } = run('--stub', '--brand', '76', '--json');
  assert.equal(rc, 1);
  const j = JSON.parse(out);
  assert.equal(j.context.brand, 76);
  assert.equal(j.checks.find(c => c.id === 'C1').ok, true);
  const auth = run('--stub', '--stub-case=authorization-ready');
  assert.match(auth.out, /authorization_id 非空应付单 1 行/);
  const worker = run('--stub', '--stub-case=real-worker');
  assert.match(worker.out, /worker 有效 openid 2 个，其中测试值 1 个/);
});

test('P7 静态只读纪律：无写库、无关开关、无微信调用', () => {
  assert.doesNotMatch(SRC, /\b(INSERT|UPDATE|DELETE|REPLACE)\s+INTO\b/i, '不得含写库语句');
  assert.doesNotMatch(SRC, /process\.env\.XIAOYI_PAYOUT_REAL\s*=/, '不得修改真实开关');
  assert.doesNotMatch(SRC, /\bUPDATE\s+[a-z_]+\s+SET\b/i, '不得 UPDATE 任何表');
  // dry_run = 0 只允许出现在 makeStub 夹具里模拟开窗态，不得出现在真实源读取路径
  assert.equal((SRC.match(/dry_run = 0;/g) || []).length, 1, 'dry_run=0 仅允许 1 处夹具');
  assert.ok(SRC.indexOf('dry_run = 0;') < SRC.indexOf('async function makeRealSource'),
    'dry_run=0 必须位于 makeStub 段');
  assert.doesNotMatch(SRC, /require\(['"](?:wechatpay|wechat|axios|node-fetch)['"]\)/, '不得引入微信/HTTP 客户端');
  // C9 端点分流判据只允许静态只读源码，禁止 require 出金服务（否则会加载私钥/HTTP 客户端）
  assert.doesNotMatch(SRC, /require\([^)]*MchTransferService|require\([^)]*PayoutIssuanceService/, '不得 require 出金服务');
  assert.match(SRC, /fs\.readFileSync\(svcPath/, '端点分流判据必须静态只读源码');
  assert.match(SRC, /process\.exitCode\s*=\s*ready\s*\?\s*0\s*:\s*1/, 'ready 决定退出码');
  assert.match(SRC, /不写库、不改配置、不关 dry_run、不打开 XIAOYI_PAYOUT_REAL、不调用微信/, '只读纪律写入头注释');
  // 生产依赖只在 backend/node_modules，脚本必须显式锚定，否则真实模式 require 失败
  assert.match(SRC, /createRequire\(\s*path\.join\(__dirname, '\.\.', 'backend', 'package\.json'\)/);
  assert.match(SRC, /backendRequire\('dotenv'\)\.config/);
  assert.match(SRC, /backendRequire\('mysql2\/promise'\)/);
  assert.doesNotMatch(SRC, /^\s*const mysql = require\('mysql2\/promise'\);/m);
});

test('P9 C9 授权表/端点分流：开窗要求生效授权，静态契约不得被绕过', () => {
  const opened = run('--stub', '--stub-case=real-switch-on', '--for-open');
  assert.deepEqual(failedIds(opened.out), []);
  assert.match(opened.out, /PASS\s+C9 .*effective_authorizations=1/);
  const missing = run('--stub', '--stub-case=auth-table-missing');
  assert.match(missing.out, /FAIL\s+C9 .*table=missing/);
  assert.match(SRC, /URL_PATH_AUTHORIZED_TRANSFER/);
  // C9 静态契约须校验「签名 path 与实际请求同源」（源码里是正则字面量，用 includes 精确匹配）
  assert.ok(SRC.includes('createSignature\\(config\\.privateKey,\\s*method,\\s*urlPath'),
    'C9 必须校验签名 path 同源');
  assert.match(SRC, /!FOR_OPEN \|\| effectiveAuth >= 1/);
});

test('P8 静态契约：①②④ 三项人工项与 ack 开关成对存在', () => {
  for (const [id, keyword, flag] of [
    ['M1', '异主体绑定', '--ack-appid-binding'],
    ['M2', 'authorization_id', '--ack-authorization'],
    ['M3', '小额验证', '--ack-small-verification'],
  ]) {
    assert.match(SRC, new RegExp(`add\\('${id}'`), `${id} 必须存在`);
    assert.match(SRC, new RegExp(keyword), `${id} 关键词缺失`);
    assert.match(SRC, new RegExp(flag.replace(/[-]/g, '\\-')), `${flag} 缺失`);
  }
  assert.match(SRC, /manualPending\s*=\s*checks\.filter\(c => c\.level === 'manual' && !c\.ack\)/);
  assert.match(SRC, /const ready\s*=\s*autoFail\.length === 0 && manualPending\.length === 0/);
});
