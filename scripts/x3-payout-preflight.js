#!/usr/bin/env node
/**
 * X3 真实出金「开窗前」preflight 自检（P2-6d，设计文档 §7.26）
 *
 * 只读纪律：只发 SELECT、只读文件、只读 env。
 *   不写库、不改配置、不关 dry_run、不打开 XIAOYI_PAYOUT_REAL、不调用微信、
 *   不替人确认微信侧/运营侧动作（①②④ 必须显式 --ack-* 才计入 ready）。
 *
 * 用法：
 *   node scripts/x3-payout-preflight.js
 *   node scripts/x3-payout-preflight.js --json
 *   node scripts/x3-payout-preflight.js --brand 76
 *   node scripts/x3-payout-preflight.js --for-open            # 反转 C5：要求双开关已开启
 *   node scripts/x3-payout-preflight.js --ack-appid-binding --ack-authorization --ack-small-verification
 *   node scripts/x3-payout-preflight.js --stub --stub-case=missing-cert   # 内存夹具，无 DB
 *
 * 退出码：ready（自动项全 PASS 且 MANUAL 全 ack）= 0；否则 1。
 * stub-case：ok / no-config / missing-cert / no-v3key / local-notify /
 *            real-switch-on / bad-appid / inflight-dirty / authorization-ready / real-worker
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
const has = flag => argv.includes(flag);
const valueOf = flag => {
  const i = argv.findIndex(a => a === flag || a.startsWith(`${flag}=`));
  if (i < 0) return null;
  return argv[i].includes('=') ? argv[i].slice(argv[i].indexOf('=') + 1) : argv[i + 1];
};

const STUB = has('--stub');
const JSON_OUT = has('--json');
const FOR_OPEN = has('--for-open');
const BRAND_RAW = valueOf('--brand');
const BRAND = BRAND_RAW && /^\d+$/.test(BRAND_RAW) ? Number(BRAND_RAW) : null;
const STUB_CASE = valueOf('--stub-case') || 'ok';
const STUB_CASES = new Set([
  'ok', 'no-config', 'missing-cert', 'no-v3key', 'local-notify', 'real-switch-on',
  'bad-appid', 'inflight-dirty', 'authorization-ready', 'real-worker', 'auth-table-missing',
]);
const ACK = {
  M1: has('--ack-appid-binding'),
  M2: has('--ack-authorization'),
  M3: has('--ack-small-verification'),
};
const ACK_FLAGS = { M1: '--ack-appid-binding', M2: '--ack-authorization', M3: '--ack-small-verification' };

const CERT_PATH = '/opt/xiaoyi-banyun/backend/certs/1623979720_20260711_cert/apiclient_key.pem';
const RECEIPT_PATH = '/api/v1/payments/wechat/transfer-notify';

function makeStub(caseName) {
  const config = [{
    id: 1,
    brand_tenant_id: 76,
    mch_id: '1623979720',
    app_id: 'wx8337b2680ffdd7c8',
    serial_no: '4C2F05A2504FA3844C28115660AB14CE603F2EAB',
    key_path: CERT_PATH,
    api_v3_key_ref: 'WECHAT_API_V3_KEY',
    transfer_scene_id: '1009',
    transfer_notify_url: `https://api.ifyes.top${RECEIPT_PATH}`,
    payout_channel: 'xiaoyi',
    dry_run: 1,
    status: 1,
  }];
  const env = { WECHAT_API_V3_KEY: 'D'.repeat(32) };
  const files = new Set([CERT_PATH]);
  const users = [{ id: 2, role: 'worker', openid: 'oXiaoBanDengTest001' }];
  let obligations = [];
  let orders = [];
  // A2 甲：payout_authorizations（迁移 010）。默认空表 = 表结构可用但尚无生效授权。
  let authorizations = [];
  let authTableAvailable = true;

  switch (caseName) {
    case 'no-config': config.length = 0; break;
    case 'missing-cert': files.clear(); break;
    case 'no-v3key': delete env.WECHAT_API_V3_KEY; break;
    case 'local-notify': config[0].transfer_notify_url = `http://127.0.0.1:3001${RECEIPT_PATH}`; break;
    case 'real-switch-on':
      // 开窗态夹具：前置齐全（双开关已开 + 已有一次真实工人授权生效）
      env.XIAOYI_PAYOUT_REAL = 'true';
      config[0].dry_run = 0;
      authorizations = [{ state: 'TAKING_EFFECT', authorization_id: 'AUTH-REAL-001' }];
      break;
    case 'bad-appid': config[0].app_id = 'bad'; config[0].mch_id = ''; break;
    case 'inflight-dirty':
      obligations = [{ status: 'claimed', authorization_id: null }];
      orders = [{ state: 'pending', dry_run: 1 }];
      break;
    case 'authorization-ready':
      obligations = [{ status: 'payable', authorization_id: 'AUTH-REAL-001' }];
      authorizations = [{ state: 'TAKING_EFFECT', authorization_id: 'AUTH-REAL-001' }];
      break;
    case 'auth-table-missing':
      authTableAvailable = false;
      break;
    case 'real-worker':
      users.push({ id: 3, role: 'worker', openid: 'oRealWorkerOpenidXXXX' });
      break;
    default: break;
  }

  const count = (arr, fn) => [{ n: arr.filter(fn).length }];
  return {
    env,
    fileExists: p => files.has(p),
    q: async (sql, args = []) => {
      if (sql.includes('FROM wechat_mch_transfer_config')) {
        return config.filter(c => !BRAND || c.brand_tenant_id === (args[0] || BRAND));
      }
      if (sql.includes('FROM payout_authorizations')) {
        if (!authTableAvailable) return [];
        return count(authorizations, a => a.state === 'TAKING_EFFECT' && a.authorization_id);
      }
      if (sql.includes('authorization_id IS NOT NULL')) {
        return count(obligations, o => o.authorization_id);
      }
      if (sql.includes("status = 'claimed'")) {
        return count(obligations, o => o.status === 'claimed');
      }
      if (sql.includes('state NOT IN')) {
        return count(orders, o => !['SUCCESS', 'FAILED', 'CLOSED'].includes(o.state));
      }
      if (sql.includes("role = 'worker'") && sql.includes('LIKE')) {
        return count(users, u => /test/i.test(u.openid || ''));
      }
      if (sql.includes("role = 'worker'")) {
        return count(users, u => u.openid);
      }
      if (sql.includes('FROM payout_obligations')) return [{ n: obligations.length }];
      return [];
    },
    close: async () => {},
  };
}

async function makeRealSource() {
  // 依赖装在 backend/node_modules（PM2 exec cwd 也是 backend），脚本却在 scripts/ 下，
  // 常规 require 向上找不到；用 createRequire 锚到 backend/package.json，零新依赖。
  const backendRequire = require('node:module').createRequire(
    path.join(__dirname, '..', 'backend', 'package.json'));
  backendRequire('dotenv').config({ path: path.join(__dirname, '..', 'backend', '.env') });
  const mysql = backendRequire('mysql2/promise');
  const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    charset: 'utf8mb4',
    connectTimeout: 10000,
  });
  return {
    env: process.env,
    fileExists: p => {
      if (!p) return false;
      try {
        const st = fs.statSync(p);
        return st.isFile() && st.size > 0;
      } catch {
        return false;
      }
    },
    q: async (sql, args = []) => {
      const [rows] = await pool.execute(sql, args);
      return rows;
    },
    close: () => pool.end(),
  };
}

async function main() {
  const src = STUB ? makeStub(STUB_CASE) : await makeRealSource();
  const checks = [];
  const add = (id, name, ok, detail, level = 'auto', ack = false) => {
    checks.push({ id, name, level, ok: !!ok, detail: String(detail), ack: !!ack });
  };

  try {
    const brandClause = BRAND ? ' AND brand_tenant_id = ?' : '';
    const brandArgs = BRAND ? [BRAND] : [];
    const configs = await src.q(
      `SELECT * FROM wechat_mch_transfer_config WHERE 1 = 1${brandClause} ORDER BY id`, brandArgs);
    const active = configs.find(c => Number(c.status) === 1) || configs[0] || null;
    const env = src.env;
    const keyRef = (active && active.api_v3_key_ref) || 'WECHAT_API_V3_KEY';
    const v3Key = env[keyRef] || '';
    const realOn = env.XIAOYI_PAYOUT_REAL === 'true';
    const dryOff = !!active && Number(active.dry_run) === 0;
    const safe = !realOn && !!active && Number(active.dry_run) === 1;
    const fullyOpen = realOn && dryOff;

    add('C1', '商户转账配置行存在且启用',
      configs.length > 0 && configs.some(c => Number(c.status) === 1 && c.payout_channel === 'xiaoyi'),
      `rows=${configs.length}${BRAND ? ` brand=${BRAND}` : ''} status=${active ? active.status : 'n/a'} channel=${active ? active.payout_channel : 'n/a'}`);
    add('C2', '商户私钥文件与证书序列号齐备',
      !!active && !!active.serial_no && src.fileExists(active.key_path),
      `serial_no=${active && active.serial_no ? 'set' : 'missing'} key_path=${active && active.key_path ? active.key_path : 'n/a'}`);
    add('C3', 'APIv3 密钥存在且为 32 位',
      v3Key.length === 32, `ref=${keyRef} len=${v3Key.length}`);
    add('C4', '回执地址为公网 https 且指向回执端点',
      !!active && /^https:\/\//.test(active.transfer_notify_url || '') &&
        String(active.transfer_notify_url || '').includes(RECEIPT_PATH),
      `notify_url=${active && active.transfer_notify_url ? active.transfer_notify_url : 'n/a'}`);
    add('C5', FOR_OPEN ? '双开关已开启（开窗模式）' : '双开关处于关闭安全态（防误开）',
      FOR_OPEN ? fullyOpen : safe,
      `XIAOYI_PAYOUT_REAL=${realOn ? 'true' : 'unset'} dry_run=${active ? active.dry_run : 'n/a'}`);
    add('C6', 'app_id / mch_id 格式合规',
      !!active && /^wx[a-z0-9]{16,}$/i.test(active.app_id || '') && /^\d{8,}$/.test(active.mch_id || ''),
      `app_id=${active && active.app_id ? active.app_id : 'n/a'} mch_id=${active && active.mch_id ? active.mch_id : 'n/a'}`);

    const [authRow] = await src.q(
      "SELECT COUNT(*) AS n FROM payout_obligations WHERE authorization_id IS NOT NULL AND authorization_id <> ''");
    const [claimedRow] = await src.q("SELECT COUNT(*) AS n FROM payout_obligations WHERE status = 'claimed'");
    const [inflightRow] = await src.q(
      "SELECT COUNT(*) AS n FROM payout_orders WHERE state NOT IN ('SUCCESS','FAILED','CLOSED')");
    const [workerRow] = await src.q(
      "SELECT COUNT(*) AS n FROM users WHERE role = 'worker' AND openid IS NOT NULL AND openid <> ''");
    const [testWorkerRow] = await src.q(
      "SELECT COUNT(*) AS n FROM users WHERE role = 'worker' AND openid IS NOT NULL AND openid <> '' AND (openid LIKE '%test%' OR openid LIKE '%Test%')");
    const authCount = Number(authRow ? authRow.n : 0);
    const claimed = Number(claimedRow ? claimedRow.n : 0);
    const inflight = Number(inflightRow ? inflightRow.n : 0);
    const workers = Number(workerRow ? workerRow.n : 0);
    const testWorkers = Number(testWorkerRow ? testWorkerRow.n : 0);

    add('C7', '开窗前无在途脏数据',
      claimed === 0 && inflight === 0,
      `claimed_obligations=${claimed} inflight_payout_orders=${inflight}`);
    add('C8', 'stub 夹具用例合法',
      !STUB || STUB_CASES.has(STUB_CASE),
      STUB ? `stub-case=${STUB_CASE}` : 'real-mode');

    // C9（A2 甲，迁移 010）：授权表可用 + 免确认端点分流契约正确。
    // 只读纪律：端点分流用静态读源码判定，不 require 出金服务（避免加载私钥/HTTP 客户端）。
    const svcPath = path.join(__dirname, '..', 'backend', 'services', 'MchTransferService.js');
    let svcSrc = '';
    try { svcSrc = fs.readFileSync(svcPath, 'utf8'); } catch { svcSrc = ''; }
    const endpointSplitOk =
      /URL_PATH_AUTHORIZED_TRANSFER\s*=\s*'\/v3\/fund-app\/mch-transfer\/transfer-bills\/transfer'/.test(svcSrc) &&
      /function resolveTransferEndpoint\s*\(/.test(svcSrc) &&
      /createSignature\(config\.privateKey,\s*method,\s*urlPath/.test(svcSrc);
    let authTableRow = null;
    try {
      [authTableRow] = await src.q(
        "SELECT COUNT(*) AS n FROM payout_authorizations WHERE state = 'TAKING_EFFECT' AND authorization_id IS NOT NULL AND authorization_id <> ''");
    } catch { authTableRow = null; }
    const authTableOk = !!authTableRow && authTableRow.n !== undefined;
    const effectiveAuth = Number(authTableOk ? authTableRow.n : 0);
    add('C9', '授权表可用且免确认端点分流契约正确',
      authTableOk && endpointSplitOk && (!FOR_OPEN || effectiveAuth >= 1),
      `effective_authorizations=${effectiveAuth} table=${authTableOk ? 'ok' : 'missing'} endpoint_split=${endpointSplitOk ? 'ok' : 'broken'}${FOR_OPEN ? ' forOpen要求>=1' : ''}`);

    add('M1', '① 小蚁 AppID 与商户号异主体绑定（微信商户平台两函）',
      false, `app_id=${active && active.app_id ? active.app_id : 'n/a'} -> mch_id=${active && active.mch_id ? active.mch_id : 'n/a'}（外部动作，代码不可判定）`,
      'manual', ACK.M1);
    add('M2', '② 小程序内免确认收款授权 authorization_id',
      false, `authorization_id 非空应付单 ${authCount} 行 / 生效授权 ${effectiveAuth} 条（外部动作，代码不可判定）`,
      'manual', ACK.M2);
    add('M3', '④ 真实工人收款人 + 小额验证',
      false, `worker 有效 openid ${workers} 个，其中测试值 ${testWorkers} 个（外部动作，代码不可判定）`,
      'manual', ACK.M3);
  } finally {
    await src.close();
  }

  const autoFail = checks.filter(c => c.level === 'auto' && !c.ok);
  const manualPending = checks.filter(c => c.level === 'manual' && !c.ack);
  const ready = autoFail.length === 0 && manualPending.length === 0;
  const blockers = [
    ...autoFail.map(c => ({ kind: 'FAIL', id: c.id, name: c.name, detail: c.detail })),
    ...manualPending.map(c => ({
      kind: 'MANUAL', id: c.id, name: c.name, detail: c.detail, flag: ACK_FLAGS[c.id],
    })),
  ];
  const activeRow = checks.find(c => c.id === 'C6');
  const context = {
    mode: STUB ? `stub:${STUB_CASE}` : 'real',
    forOpen: FOR_OPEN,
    brand: BRAND,
    appidMchid: activeRow ? activeRow.detail : 'n/a',
    dryRunSwitch: checks.find(c => c.id === 'C5').detail,
  };

  if (JSON_OUT) {
    console.log(JSON.stringify({ ready, checks, context, blockers }, null, 2));
  } else {
    console.log('=== X3 开窗前 preflight（只读，不写库/不改配置/不调微信）===');
    for (const c of checks) {
      const mark = c.level === 'manual' ? (c.ack ? 'ACK  ' : 'MANUAL') : (c.ok ? 'PASS ' : 'FAIL ');
      console.log(`${mark} ${c.id} ${c.name} — ${c.detail}`);
    }
    console.log('--- 上下文 ---');
    for (const [k, v] of Object.entries(context)) console.log(`  ${k}: ${v}`);
    console.log(`--- 阻塞项 (${blockers.length}) ---`);
    for (const b of blockers) {
      console.log(`  [${b.kind}] ${b.id} ${b.name}${b.flag ? ` → 需 ${b.flag}` : ''}`);
      console.log(`         ${b.detail}`);
    }
    console.log(`=== READY=${ready} | 自动 FAIL=${autoFail.length} | 待确认 MANUAL=${manualPending.length} ===`);
    if (ready) {
      console.log('✅ 可进入开窗 SOP（本脚本未改动任何配置；开窗动作由运维执行）');
    } else {
      console.log(`⛔ 不可开窗：${autoFail.length} 项自动判据失败 / ${manualPending.length} 项外部动作待人工确认`);
    }
  }
  process.exitCode = ready ? 0 : 1;
}

main().catch(e => {
  const msg = e && e.message ? e.message : String(e);
  console.error(`PREFLIGHT_ERROR ${msg}（DB 不可达/依赖缺失时属预期，脚本未改动任何状态）`);
  process.exitCode = 2;
});
