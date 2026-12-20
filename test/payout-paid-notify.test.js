/**
 * test/payout-paid-notify.test.js —— 资金链审查 §4 ③ 小蚁侧已付出站判据
 *
 * 覆盖：签名/幂等键/目标 URL 纯函数、脏参数 fail-closed、出站纪律静态闸门
 *      （失败不回滚关账、AKC 后 fire-and-forget、审计留痕、对账 ⑦ 段）。
 * 运行：node --test test/payout-paid-notify.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const N = require('../backend/services/webhook/SaasPayoutNotifier.js');
const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('① 签名与 SaaS 侧对称：sha256=<hex> of HMAC(`${timestamp}.${rawBody}`)', () => {
  const raw = JSON.stringify({ event_type: N.EVENT_TYPE, out_bill_no: 'WX-1', points: [] });
  const ts = '1766020000';
  const expected =
    'sha256=' + crypto.createHmac('sha256', 'sec').update(`${ts}.${raw}`).digest('hex');
  assert.strictEqual(N.buildSignature('sec', ts, raw), expected);
  // 跨仓静态契约：本地开发布局与同机生产布局（/opt/xiaoyi-banyun + /opt/wuliu-saas）不同，
  // 允许 SAAS_HANDLER_PATH 显式覆盖；候选全部落空必须 fail-closed，不得静默跳过。
  const SAAS_HANDLER_REL = 'backend/api/handlers/webhook/xiaoyiPayoutPaid.js';
  const saasHandlerCandidates = [
    process.env.SAAS_HANDLER_PATH,
    path.resolve(ROOT, '..', '..', '战旗出行', 'wuliu-saas', SAAS_HANDLER_REL),
    path.resolve(ROOT, '..', 'wuliu-saas', SAAS_HANDLER_REL),
    '/opt/wuliu-saas/' + SAAS_HANDLER_REL,
  ].filter(Boolean);
  const saasHandlerPath = saasHandlerCandidates.find(p => fs.existsSync(p));
  assert.ok(saasHandlerPath, 'SaaS webhook handler 未找到，跨仓签名契约无法核实');
  const saasHandler = fs.readFileSync(saasHandlerPath, 'utf8');
  // 跨仓遗留项①收口：SaaS 接收端已上 v2 双验签，签名算法集中到共享工具。
  // 发布顺序：接收端新旧都收 → 发送端由 XIAOYI_WEBHOOK_SIGN_V2=1 切 v2 →
  // 稳定后 XIAOYI_WEBHOOK_REQUIRE_V2=1 撤旧。工具必须同时具备双串与撤旧开关。
  assert.match(saasHandler, /utils\/xiaoyiWebhookSignature\.js/);
  assert.match(saasHandler, /startsWith\('PAID-'\)/);
  const saasUtilPath = path.resolve(saasHandlerPath, '../../../../utils/xiaoyiWebhookSignature.js');
  assert.ok(fs.existsSync(saasUtilPath), 'SaaS 双验签工具缺失，跨仓签名契约无法核实');
  const saasUtil = fs.readFileSync(saasUtilPath, 'utf8');
  assert.match(saasUtil, /\$\{timestamp\}\.\$\{rawBody\}/);
  assert.match(saasUtil, /\$\{timestamp\}\.\$\{eventId\}\.\$\{rawBody\}/);
  assert.match(saasUtil, /crypto\.timingSafeEqual/);
  assert.match(saasUtil, /XIAOYI_WEBHOOK_REQUIRE_V2/);
});

test('② 幂等键 PAID-<out_bill_no>，重试不换号', () => {
  assert.strictEqual(N.eventIdFor('WX-1'), 'PAID-WX-1');
  assert.strictEqual(N.EVENT_TYPE, 'order.loading.payable.paid');
  const src = read('backend/services/webhook/SaasPayoutNotifier.js');
  assert.match(src, /const eventId = eventIdFor\(outBillNo\)/);
  assert.match(src, /'X-Event-ID': eventId/);
  assert.deepStrictEqual(N.RETRY_DELAYS_MS, [1000, 2000, 4000]);
});

test('③ 目标 URL 可用 env 覆盖，缺省走公网 SaaS webhook', () => {
  const saved = process.env.XIAOYI_PAYOUT_PAID_URL;
  delete process.env.XIAOYI_PAYOUT_PAID_URL;
  assert.strictEqual(N.targetUrl(), 'https://api.ifyes.top/api/webhook/incoming/xiaoyi/payout-paid');
  process.env.XIAOYI_PAYOUT_PAID_URL = 'http://127.0.0.1:3000/api/webhook/incoming/xiaoyi/payout-paid';
  assert.match(N.targetUrl(), /127\.0\.0\.1:3000/);
  if (saved === undefined) delete process.env.XIAOYI_PAYOUT_PAID_URL;
  else process.env.XIAOYI_PAYOUT_PAID_URL = saved;
});

test('④ 脏参数不触发投递，fail-closed', async () => {
  assert.deepStrictEqual(await N.notifyPaid({}), { ok: false, code: 'INVALID_PARAMS' });
  assert.deepStrictEqual(await N.notifyPaid({ outBillNo: 'X', pointKeys: [] }), { ok: false, code: 'INVALID_PARAMS' });
});

test('⑤ 出站纪律：密钥缺失留痕、失败不抛、审计事件成对', () => {
  const src = read('backend/services/webhook/SaasPayoutNotifier.js');
  assert.match(src, /order\.paid-notify-fail/);
  assert.match(src, /order\.paid-notify/);
  // T4.3：单环境密钥改为按品牌反查平台，密钥缺失归入 PLATFORM_UNAVAILABLE
  assert.match(src, /PLATFORM_UNAVAILABLE/);
  assert.match(src, /return \{ ok: false, code: 'DELIVERY_FAILED'/);
  assert.match(src, /validateStatus: \(\) => true/);
  assert.match(src, /timeout: 8000/);
  assert.ok(!/connection\.rollback\(\)/.test(src), 'notifier 不得执行事务回滚');
});

test('⑥ 关账事务只查 point_key、不出站、不回滚 paid', () => {
  const ledger = read('backend/services/PayoutLedgerService.js');
  const seg = ledger.slice(ledger.indexOf('async function closeByNotify'), ledger.indexOf('async function recordTransferIssued'));
  assert.match(seg, /SELECT point_key FROM payout_obligations/);
  assert.match(seg, /outBillNo: out_bill_no, pointKeys/);
  assert.match(seg, /UPDATE payout_obligations SET status = \?/);
  assert.match(seg, /await connection\.commit\(\)/);
  assert.ok(!/axios|notifyPaid/.test(seg));
});

test('⑦ ACK 之后 fire-and-forget，微信回执 RT 不含出站 RT', () => {
  const ctrl = read('backend/controllers/MchTransferController.js');
  const ack = ctrl.indexOf('return res.status(200).json({ code: \'SUCCESS\'');
  const notify = ctrl.indexOf('SaasPayoutNotifier.notifyPaid(');
  assert.ok(ack > 0 && notify > 0 && notify < ack, 'notify 必须在 ACK 之前发起但不 await');
  assert.match(ctrl.slice(notify, ack), /\.catch\(/);
  assert.ok(!/await SaasPayoutNotifier/.test(ctrl));
});

test('⑧ 对账 ⑦ 段：close 与成功出站留痕成对，失败单独计数', () => {
  const src = read('scripts/reconcile-mch-payouts.js');
  assert.match(src, /⑦ 已付关账均有成功出站回写留痕/);
  assert.match(src, /closesWithKeys === notified/);
  assert.match(src, /order\.paid-notify-fail/);
  assert.match(src, /order\.close/);
});

test('⑨ 载荷不含 openid / PII，金额按分', () => {
  const src = read('backend/services/webhook/SaasPayoutNotifier.js');
  assert.match(src, /amount_cents: Number\(r\.amount_cents \|\| 0\)/);
  assert.ok(!/worker_openid|worker_user_id|phone|authorization_id/.test(src));
});
