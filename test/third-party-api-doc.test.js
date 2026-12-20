'use strict';

/**
 * 对外第三方租户 API 文档 判据（2026-12-20）
 *
 * 背景：仓库原有 docs/第三方订单API接入指南.md 混了「遗留 SaaS 双轨链路」与
 * 「新第三方租户 v2 契约」两套口径：正文教 x-tenant-code、给旧签名算法
 * `${eventType}.${timestamp}.${JSON.stringify(data)}`，还夹带内部表名/服务文件路径。
 * 直接发给第三方会造成接驳错误。因此新建独立对外文档，并用本判据锁死三件事：
 *   ① 口径唯一（新第三方 v2，不含遗留口径与内部实现标识）
 *   ② 端点/事件/字段与代码契约一致（防文档漂移）
 *   ③ 旧指南必须带「勿对外交付」横幅并指向新文档
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DOC_PATH = path.join(ROOT, 'docs', '第三方租户API接口文档.md');
const LEGACY_PATH = path.join(ROOT, 'docs', '第三方订单API接入指南.md');
const V1_ROUTES = path.join(ROOT, 'backend', 'routes', 'v1.js');
const CALLBACK_SERVICE = path.join(ROOT, 'backend', 'services', 'StatusCallbackService.js');
const SELF_SERVICE = path.join(ROOT, 'backend', 'services', 'PlatformSelfService.js');
const ORDER_CONTROLLER = path.join(ROOT, 'backend', 'controllers', 'ThirdPartyOrderController.js');
const ORDER_SCHEMA = path.join(ROOT, 'openapi', 'components', 'schemas', 'third-party.yaml');
const PAYABLE_CONTROLLER = path.join(ROOT, 'backend', 'controllers', 'PlatformPayableController.js');

const read = (p) => fs.readFileSync(p, 'utf8');
const DOC = read(DOC_PATH);
const LEGACY = read(LEGACY_PATH);

// 只允许出现在内部文档、绝不能出现在对外交付物里的实现标识
const INTERNAL_MARKERS = [
  'backend/',
  'LoadingReportService',
  'StatusCallbackService',
  'ThirdPartyPlatform',
  'PayoutLedgerService',
  'payout_obligations',
  'payout_orders',
  'payout_audit',
  'incoming_webhook_logs',
  'configEncryption',
  'api_secret_next',
  'wechat_mch_transfer_config',
  'XIAOYI_PAYOUT_REAL',
  'enc:v2',
  'order_callbacks',
];

// 把 v1.js 中所有 apiKeyAuth 保护的路由还原为对外完整路径
function apiKeyEndpoints() {
  const src = read(V1_ROUTES);
  const re = /router\.(?:get|post|put|delete)\('([^']+)',\s*apiKeyAuth/g;
  const out = new Set();
  let m;
  while ((m = re.exec(src)) !== null) {
    out.add('/api/v1' + m[1].replace(/:([A-Za-z_]+)/g, '{$1}'));
  }
  return [...out];
}

// 从 OpenAPI ThirdPartyOrderCreate 提取第一层 properties 字段名
function orderCreateFields() {
  const src = read(ORDER_SCHEMA);
  const block = src.slice(
    src.indexOf('ThirdPartyOrderCreate:'),
    src.indexOf('ThirdPartyOrder:')
  );
  return [...block.matchAll(/^    ([a-z_]+):$/gm)].map((m) => m[1]);
}

test('① 对外文档存在、自包含且标注唯一权威与版本', () => {
  assert.ok(fs.existsSync(DOC_PATH));
  assert.ok(DOC.length > 12000, '文档须自包含，不得是空壳/链接列表');
  assert.match(DOC, /唯一对外权威接口文档/);
  assert.match(DOC, /版本 \*\*v3\.5\*\*/);
  assert.match(DOC, /v3\.4 修订说明（正式交付版）/);
  assert.match(DOC, /v3\.5 修订说明（正向派单链路实证）/);
  assert.match(DOC, /https:\/\/api\.xiaoyibanyun\.com\/api\/v1/);
  for (const h of ['认证与凭据', '端点速查', '状态回调', '错误码汇总', '联调与上线检查清单', 'SDK 示例', '正式交付实例']) {
    assert.ok(DOC.includes(h), `缺少章节 ${h}`);
  }
});

test('② 口径唯一：不得出现遗留旧签名算法的可复用示例', () => {
  // 允许「不要复用旧算法」的否定提示，但不允许把旧算法写成可用口径/示例代码
  assert.doesNotMatch(DOC, /签名算法：`HMAC-SHA256\(event_type/);
  assert.doesNotMatch(DOC, /const signString = /);
  assert.doesNotMatch(DOC, /createHmac\('sha256', apiSecret\)/);
  assert.match(DOC, /不要复用任何/);
  // 新第三方 v2 必须是唯一签名口径
  assert.match(DOC, /\$\{timestamp\}\.\$\{eventId\}\.\$\{rawBody\}/);
  assert.match(DOC, /sha256=<hex>/);
  assert.match(DOC, /X-Event-ID/);
  assert.match(DOC, /X-Timestamp/);
  assert.match(DOC, /X-Signature/);
  assert.match(DOC, /300 秒/);
  assert.match(DOC, /timingSafeEqual/);
  assert.match(DOC, /原始 body/i);
});

test('③ 身份模型：明确 x-tenant-code 被废弃，且不得把它写成请求头要求', () => {
  assert.match(DOC, /不接受 `x-tenant-code`/);
  assert.match(DOC, /API Key 唯一决定租户身份/);
  assert.match(DOC, /X-Api-Key/);
  for (const bad of [
    '-H "x-tenant-code:',
    "'x-tenant-code':",
    'x-tenant-code: tenant_code_here',
    '"x-tenant-code"',
  ]) {
    assert.ok(!DOC.includes(bad), `对外文档不得把 ${bad} 写成请求头/SDK 示例`);
  }
});

test('④ 不得泄露内部实现标识（表名 / 服务文件路径 / 内部开关）', () => {
  for (const marker of INTERNAL_MARKERS) {
    assert.ok(!DOC.includes(marker), `对外文档不得含内部标识 ${marker}`);
  }
  // 不得写入任何疑似真实密钥值（64 位连续 hex）
  assert.doesNotMatch(DOC, /[0-9a-f]{64}/i);
});

test('⑤ 端点清单与 backend/routes/v1.js 的 apiKeyAuth 路由一致（防漂移）', () => {
  const eps = apiKeyEndpoints();
  // /platforms/{code} 有 GET+PUT 两条路由，去重后为 9 个唯一路径
  assert.ok(eps.length >= 9, `应能提取到至少 9 个 apiKeyAuth 端点，实际 ${eps.length}`);
  for (const ep of eps) {
    assert.ok(DOC.includes(ep), `对外文档端点速查缺少 ${ep}`);
  }
  assert.match(DOC, /\/api\/v1\/webhook\/incoming\/\{platform_code\}\/payable/);
});

test('⑥ 回调事件与 StatusCallbackService 一致，且含催缴事件', () => {
  const src = read(CALLBACK_SERVICE);
  // 只取头部「事件：」声明行，避免把 order.source 之类的属性访问误当作事件名
  const declared = src.match(/事件：([^\n]+)/);
  assert.ok(declared, '服务头部须声明事件清单');
  const events = [...new Set([...declared[1].matchAll(/order\.[a-z_]+(?:\.[a-z_]+)*/g)].map((m) => m[0]))];
  assert.equal(events.length, 4, '应提取到 4 个状态事件');
  for (const ev of events) {
    assert.ok(DOC.includes(ev), `对外文档缺少事件 ${ev}`);
  }
  assert.ok(src.includes('order.loading.payable.overdue') || DOC.includes('order.loading.payable.overdue'));
  assert.match(DOC, /order\.loading\.payable\.overdue/);
  assert.match(DOC, /\[1000, 2000, 4000\]/);
  assert.match(DOC, /最多 3 次/);
});

test('⑦ 派单字段覆盖 OpenAPI ThirdPartyOrderCreate 全部 properties', () => {
  const fields = orderCreateFields();
  assert.ok(fields.length >= 20, `应提取到至少 20 个派单字段，实际 ${fields.length}`);
  for (const f of fields) {
    assert.ok(DOC.includes(f), `对外文档缺少派单字段 ${f}`);
  }
  // T2/T6 增量字段也必须对外可见
  for (const f of ['payer_platform_code', 'plate_number', 'dry_run', 'subscribed_events', 'key_ref']) {
    assert.ok(DOC.includes(f), `对外文档缺少字段 ${f}`);
  }
  assert.match(DOC, /整数分/);
  assert.match(DOC, /派单即锁/);
});

test('⑧ 错误码、风控承诺与联调清单齐备', () => {
  for (const code of [
    'PLATFORM_SUSPENDED', 'PLATFORM_NOT_MIGRATED', 'TENANT_NOT_ACTIVE',
    'INVALID_SIGNATURE', 'MISSING_LOADING_FEE', 'LOADING_FEE_EXCEEDS_AMOUNT',
    'PAYER_BRAND_UNRESOLVED', 'OBLIGATION_NOT_CALIBRATABLE', 'BRAND_MISMATCH',
    'PLATFORM_CODE_MISMATCH', 'ENTITY_NAME_MISMATCH', 'CREDENTIAL_NOT_ACCEPTED',
    'OWNER_TENANT_NOT_BOUND',
  ]) {
    assert.ok(DOC.includes(code), `对外文档缺少错误码 ${code}`);
  }
  assert.match(DOC, /欠付冻结/);
  assert.match(DOC, /工人救济三层/);
  assert.match(DOC, /双密钥轮换|双密钥/);
  assert.match(DOC, /商户号绑定走\*\*人工审批\*\*/);
  assert.match(DOC, /验签使用\*\*原始 body\*\*/);
});

test('⑨ 旧指南必须带勿对外横幅并指向新文档', () => {
  assert.match(LEGACY, /内部参考文档，请勿对外交付/);
  assert.match(LEGACY, /唯一对外权威/);
  assert.match(LEGACY, /第三方租户API接口文档\.md/);
  assert.match(LEGACY, /不适用于新接入的第三方租户/);
});

// v3.3：2026-12-20 真实第三方接入联调（品牌键统一 76）暴露的口径差距。
// 判据仍从代码动态取真值，不抄一份清单，防止文档再次与实现漂移。
test('⑩ 品牌键口径与实现一致，且对外文档已讲清资金链前提', () => {
  const svc = read(SELF_SERVICE);
  const ctrl = read(ORDER_CONTROLLER);
  // 真值①：发放汇总的品牌只从平台 owner 反查，调用方不能传品牌
  assert.match(svc, /brand\s*=\s*Number\(platform\s*&&\s*platform\.owner_tenant_id\)/);
  // 真值②：商户主体名由绑定租户的 name 反查，绝不用 body 声明
  assert.match(svc, /SELECT name FROM tenants WHERE id = \?/);
  // 真值③：payer 不传/等于自己时取当前租户；显式指定时取该平台 owner
  assert.match(ctrl, /return req\.currentTenant\.id/);
  assert.match(ctrl, /return payer\.owner_tenant_id/);

  for (const s of [
    '2.4 品牌键与资金链前提', 'brand_tenant_id', 'owner_tenant_id',
    '商户号路由', '欠付', '发放汇总', '不接受第三方以任何请求参数指定',
  ]) {
    assert.ok(DOC.includes(s), `对外文档缺少品牌键口径 ${s}`);
  }
  // 两处自检真值必须与自助接口实际响应形状一致
  assert.match(DOC, /data\.platform\.owner_tenant_id/);
  assert.match(DOC, /data\.brand_tenant_id/);
  assert.match(DOC, /派单 201/);
});

test('⑪ 真实接入暴露的 8 处口径已补齐（错误码从代码提取）', () => {
  const svc = read(SELF_SERVICE);
  for (const code of [
    'PLATFORM_CODE_MISMATCH', 'ENTITY_NAME_MISMATCH',
    'CREDENTIAL_NOT_ACCEPTED', 'OWNER_TENANT_NOT_BOUND',
  ]) {
    assert.ok(svc.includes(code), `PlatformSelfService 应含错误码 ${code}`);
    assert.ok(DOC.includes(code), `对外文档缺少错误码 ${code}`);
  }
  // 真值：回调服务不读 subscribed_events，故文档不得把它写成可用的事件过滤
  assert.ok(!read(CALLBACK_SERVICE).includes('subscribed_events'),
    '回调服务若已实现订阅过滤，须同步改文档与判据');
  assert.match(DOC, /不以此字段过滤/);
  // 状态回调端点要求、异步语义、遗留路由边界
  assert.match(DOC, /专门接收本类状态回调的端点/);
  assert.match(DOC, /不要复用小蚁遗留的/);
  assert.match(DOC, /业务响应（如取消订单返回 200）不代表回调已送达/);
  assert.match(DOC, /`saas` 是遗留专用路由/);
  // 接入前四项核对与六例最小自检
  assert.match(DOC, /接入前四项核对/);
  assert.match(DOC, /最小鉴权自检（六例/);
  assert.match(DOC, /专属状态回调端点/);
});

// v3.4：首个第三方接入方由演练态升为正式交付，补交付实例与校准金额口径。
// 真值仍从代码取（不是抄一份清单），防止文档与实现再次漂移。
test('⑫ 正式交付实例与应付校准金额口径一致', () => {
  const ctrl = read(PAYABLE_CONTROLLER);
  // 真值：校准通道只认整数分 amount_cents，缺失/非法金额返回 INVALID_AMOUNT
  assert.match(ctrl, /const amountCents = Number\(data\.amount_cents\)/);
  assert.match(ctrl, /INVALID_AMOUNT/);
  assert.match(ctrl, /BRAND_MISMATCH/);

  for (const s of [
    '15 正式交付实例', 'luneng', '1623979720',
    '/api/webhook/incoming/xiaoyi/order-status',
    '/api/v1/webhook/incoming/luneng/payable',
    '受控一次性展示', 'dry_run=1', '零重投', 'amount_cents',
    'INVALID_AMOUNT', 'v2 签名',
  ]) {
    assert.ok(DOC.includes(s), `对外文档缺少正式交付口径 ${s}`);
  }
  assert.match(DOC, /校准必填/);
  assert.match(DOC, /Math\.round\(amount × 100\)/);
  assert.match(DOC, /文档版本 \*\*v3\.5\*\*/);
});

// v3.5：正向派单真实链路实证——漏传 loading_fee_cents 必被 400 MISSING_LOADING_FEE。
// 真值从 ThirdPartyOrderController.parseLoadingFeeCents 取，防文档与实现漂移。
test('⑬ 派单即锁装卸费口径与服务端校验一致', () => {
  const ctrl = read(ORDER_CONTROLLER);
  assert.match(ctrl, /function parseLoadingFeeCents\(value, amount, isLoading\)/);
  assert.match(ctrl, /MISSING_LOADING_FEE/);
  assert.match(ctrl, /INVALID_LOADING_FEE/);
  assert.match(ctrl, /LOADING_FEE_EXCEEDS_AMOUNT/);
  assert.match(ctrl, /const orderCents = Math\.round\(Number\(amount\) \* 100\)/);
  assert.match(ctrl, /is_loading=true 时 loading_fee_cents 必填/);

  for (const s of [
    'v3.5 修订说明（正向派单链路实证）',
    '15.5 正向派单链路实证与装卸费口径',
    'MISSING_LOADING_FEE',
    'Math.round(amount × 100)',
    '不要发这一单',
    'fail-closed',
    '每张作业单',
    '正向派单真实链路',
  ]) {
    assert.ok(DOC.includes(s), `对外文档缺少正向派单实证口径 ${s}`);
  }
  assert.match(DOC, /版本 \*\*v3\.5\*\*/);
  assert.match(DOC, /文档版本 \*\*v3\.5\*\*/);
});
