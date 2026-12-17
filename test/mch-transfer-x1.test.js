/**
 * test/mch-transfer-x1.test.js —— 小蚁侧商家转账 X1 骨架判据
 *
 * 覆盖：v3 签名/授权头、APIv3 回执解密（多候选密钥）、HMAC 通知验签、
 *       out_bill_no 按点幂等、dry_run 不调用微信、双开关 fail-closed、
 *       通用应付账本（幂等契约 / 冲销 / 发放单 claim / 回执关账 / 对账摘要）。
 * 运行：node --test test/mch-transfer-x1.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

// ── 注入 fake 连接，避免真实 MySQL ────────────────────────────────
const tenantPath = require.resolve('../backend/middleware/tenant');
let activeConnection = null;
let handlers = [];
const captured = [];
const baseConnection = () => ({
  execute: async (sql, params) => {
    captured.push({ sql, params });
    for (const h of handlers) {
      if (h.match.test(sql)) return h.fn(sql, params);
    }
    return [[], []];
  },
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release: () => {},
});
require.cache[tenantPath] = {
  id: tenantPath, filename: tenantPath, loaded: true,
  exports: Object.assign(() => {}, {
    getTenantConnection: () => ({ getConnection: async () => activeConnection }),
  }),
};

const cryptoUtil = require('../backend/utils/mchTransferCrypto');
const MchTransferService = require('../backend/services/MchTransferService');
const Ledger = require('../backend/services/PayoutLedgerService');

function reset(handlersArg = []) {
  handlers = handlersArg;
  captured.length = 0;
  activeConnection = baseConnection();
}

// ── 1. v3 签名与授权头 ────────────────────────────────────────────
test('createSignature 与微信 v3 签名串一致且可验签', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const ts = 1700000000;
  const nonce = 'abcdef';
  const body = '{"a":1}';
  const sig = cryptoUtil.createSignature(pem, 'POST', '/v3/fund-app/mch-transfer/transfer-bills', ts, nonce, body);
  const ok = crypto.createVerify('RSA-SHA256')
    .update(`POST\n/v3/fund-app/mch-transfer/transfer-bills\n${ts}\n${nonce}\n${body}\n`)
    .verify(publicKey, Buffer.from(sig, 'base64'));
  assert.strictEqual(ok, true);
});

test('buildAuthorization 格式完整且缺字段 fail-closed', () => {
  const auth = cryptoUtil.buildAuthorization({
    mchId: '1623979720', serialNo: 'SERIAL1', nonce: 'N', timestamp: '1700000000', signature: 'SIG',
  });
  assert.ok(auth.startsWith('WECHATPAY2-SHA256-RSA2048 mchid="1623979720"'));
  assert.ok(auth.includes('serial_no="SERIAL1"'));
  assert.strictEqual(cryptoUtil.buildAuthorization({ mchId: 'x' }), null);
});

// ── 2. APIv3 回执解密 ─────────────────────────────────────────────
function encryptResource(plain, key, nonce = '0123456789ab', aad = 'mch_payment') {
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'utf8'), Buffer.from(nonce, 'utf8'));
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(plain), 'utf8')), cipher.final()]);
  return {
    algorithm: 'AEAD_AES_256_GCM',
    ciphertext: Buffer.concat([data, cipher.getAuthTag()]).toString('base64'),
    nonce,
    associated_data: aad,
  };
}

test('decryptCallbackResource 正确解密转账回执', () => {
  const key = 'A'.repeat(32);
  const resource = encryptResource({ out_bill_no: 'XYPAY1', state: 'SUCCESS' }, key);
  const plain = cryptoUtil.decryptCallbackResource(resource, ['B'.repeat(32), key]);
  assert.deepStrictEqual(plain, { out_bill_no: 'XYPAY1', state: 'SUCCESS' });
});

test('decryptCallbackResource 密钥全错 / 算法不符 / 密文过短 → null', () => {
  const key = 'A'.repeat(32);
  const resource = encryptResource({ out_bill_no: 'X' }, key);
  assert.strictEqual(cryptoUtil.decryptCallbackResource(resource, ['B'.repeat(32)]), null);
  assert.strictEqual(cryptoUtil.decryptCallbackResource({ ...resource, algorithm: 'OTHER' }, [key]), null);
  assert.strictEqual(cryptoUtil.decryptCallbackResource({ ...resource, ciphertext: 'AA==' }, [key]), null);
  assert.strictEqual(cryptoUtil.decryptCallbackResource(null, [key]), null);
});

// ── 3. HMAC 通知验签 ──────────────────────────────────────────────
test('verifyIncomingHmac 对称验签，篡改/过期/超长 fail-closed', () => {
  const secret = 'test_secret_for_hmac_only';
  const ts = Math.floor(Date.now() / 1000).toString();
  const body = '{"event_type":"order.loading.payable"}';
  const sig = cryptoUtil.buildOutgoingHmac(secret, ts, body);
  assert.strictEqual(cryptoUtil.verifyIncomingHmac(secret, ts, `sha256=${sig}`, body), true);
  assert.strictEqual(cryptoUtil.verifyIncomingHmac(secret, ts, sig, body + ' '), false);
  assert.strictEqual(cryptoUtil.verifyIncomingHmac(secret, String(Number(ts) - 1000), sig, body), false);
  assert.strictEqual(cryptoUtil.verifyIncomingHmac('', ts, sig, body), false);
  assert.strictEqual(cryptoUtil.verifyIncomingHmac(secret, ts, sig, 'x'.repeat(300000)), false);
});

// ── 4. 转账请求体与幂等单号 ───────────────────────────────────────
const cfg = {
  app_id: 'wx_xiaoyi_appid', mch_id: '1623979720', serial_no: 'S1',
  transfer_scene_id: '1009', transfer_notify_url: 'https://api.xiaoyibanyun.com/api/v1/payments/wechat/transfer-notify',
  payout_channel: 'xiaoyi', dry_run: 1, status: 1,
};

test('toCents 按分精确，非正数返回 null', () => {
  assert.strictEqual(MchTransferService.toCents('10.05'), 1005);
  assert.strictEqual(MchTransferService.toCents(0), null);
  assert.strictEqual(MchTransferService.toCents('abc'), null);
});

test('resolveOutBillNo 稳定、按点区分、不含 PII', () => {
  const a = MchTransferService.resolveOutBillNo({ bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery' });
  const b = MchTransferService.resolveOutBillNo({ bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery' });
  const c = MchTransferService.resolveOutBillNo({ bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:3:delivery' });
  assert.strictEqual(a, b);
  assert.notStrictEqual(a, c);
  assert.ok(a.startsWith('XYPAY'));
  assert.ok(!a.includes('990075'));
  assert.strictEqual(MchTransferService.resolveOutBillNo({ bizType: 'loading_fee' }), null);
});

test('buildRequestBody 二选一收款人、必填齐备、缺 notify_url 拒绝', () => {
  const base = { outBillNo: 'XYPAY1', amountCents: 1000, remark: '装卸搬运费' };
  const byAuth = MchTransferService.buildRequestBody(cfg, { ...base, receiver: { type: 'authorization_id', ref: 'AUTH1' } });
  assert.strictEqual(byAuth.authorization_id, 'AUTH1');
  assert.ok(!('openid' in byAuth));
  assert.strictEqual(byAuth.transfer_amount, 1000);
  assert.strictEqual(byAuth.transfer_scene_id, '1009');
  const byOpenid = MchTransferService.buildRequestBody(cfg, { ...base, receiver: { type: 'openid', ref: 'oXXX' } });
  assert.strictEqual(byOpenid.openid, 'oXXX');
  assert.strictEqual(MchTransferService.buildRequestBody(cfg, { ...base }), null);
  assert.strictEqual(MchTransferService.buildRequestBody({ ...cfg, transfer_notify_url: '' }, { ...base, receiver: { type: 'openid', ref: 'oXXX' } }), null);
});

test('executeTransfer 默认 dry_run：不调用微信、回放请求体', async () => {
  reset([{ match: /FROM wechat_mch_transfer_config/, fn: () => [[{
    brand_tenant_id: 76, mch_id: '1623979720', app_id: 'wx_xiaoyi_appid', serial_no: 'S1',
    key_path: '/nonexistent/key.pem', api_v3_key_ref: 'NO_SUCH_ENV', transfer_scene_id: '1009',
    transfer_notify_url: cfg.transfer_notify_url, payout_channel: 'xiaoyi', dry_run: 1, status: 1,
  }], []] }]);
  const r = await MchTransferService.executeTransfer({
    brandTenantId: 76, outBillNo: 'XYPAY1', amountCents: 1000,
    receiver: { type: 'authorization_id', ref: 'AUTH1' },
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.dry_run, true);
  assert.strictEqual(r.requestBody.authorization_id, 'AUTH1');
  assert.ok(captured.every(c => !c.sql.includes('api.mch.weixin.qq.com')));
});

test('executeTransfer 双开关：误开 XIAOYI_PAYOUT_REAL 仍 fail-closed', async () => {
  reset([{ match: /FROM wechat_mch_transfer_config/, fn: () => [[{
    ...cfg, key_path: '/nonexistent/key.pem', api_v3_key_ref: 'NO_SUCH_ENV',
  }], []] }]);
  const prev = process.env.XIAOYI_PAYOUT_REAL;
  process.env.XIAOYI_PAYOUT_REAL = 'true';
  try {
    const r = await MchTransferService.executeTransfer({
      brandTenantId: 76, outBillNo: 'XYPAY1', amountCents: 1000,
      receiver: { type: 'openid', ref: 'oXXX' },
    });
    // config.dry_run=1 → 仍走 dry_run，不发真钱
    assert.strictEqual(r.dry_run, true);
  } finally {
    if (prev === undefined) delete process.env.XIAOYI_PAYOUT_REAL; else process.env.XIAOYI_PAYOUT_REAL = prev;
  }
});

test('executeTransfer 配置缺失 / 非 xiaoyi 通道 → 403，金额非法 → 400', async () => {
  reset([{ match: /FROM wechat_mch_transfer_config/, fn: () => [[], []] }]);
  const missing = await MchTransferService.executeTransfer({
    brandTenantId: 76, outBillNo: 'X', amountCents: 1000, receiver: { type: 'openid', ref: 'o' },
  });
  assert.strictEqual(missing.code, 'MCH_CONFIG_MISSING_OR_CHANNEL_MISMATCH');
  assert.strictEqual(missing.status, 403);
  const invalid = await MchTransferService.executeTransfer({ amountCents: 0 });
  assert.strictEqual(invalid.code, 'INVALID_AMOUNT');
});

// ── 5. 通用发放账本 ───────────────────────────────────────────────
function obligationRow(overrides = {}) {
  return {
    id: 1, biz_type: 'loading_fee', biz_ref: '990075', point_key: '990075:2:delivery',
    amount_cents: 1000, worker_openid: null, authorization_id: 'AUTH1',
    brand_tenant_id: 76, payout_channel: 'xiaoyi', status: 'payable', ...overrides,
  };
}

test('recordObligation 落账 + 同键同参回放 + 同键异参 409', async () => {
  let inserted = false;
  reset([
    { match: /FROM payout_obligations WHERE biz_type = \? AND biz_ref = \? AND point_key = \? LIMIT 1/, fn: () => inserted ? [[obligationRow()], []] : [[], []] },
    { match: /INSERT INTO payout_obligations/, fn: () => { inserted = true; return [{ insertId: 1 }, []]; } },
  ]);
  const params = {
    bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery',
    amountCents: 1000, brandTenantId: 76,
  };
  const first = await Ledger.recordObligation(params);
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.duplicate, undefined);
  const dup = await Ledger.recordObligation(params);
  assert.strictEqual(dup.duplicate, true);
  const mismatch = await Ledger.recordObligation({ ...params, amountCents: 2000 });
  assert.strictEqual(mismatch.code, 'IDEMPOTENCY_PARAM_MISMATCH');
});

test('recordObligation 非 xiaoyi 通道与非法参数 fail-closed', async () => {
  reset();
  assert.strictEqual((await Ledger.recordObligation({
    bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery',
    amountCents: 1000, brandTenantId: 76, payoutChannel: 'saas_legacy',
  })).code, 'CHANNEL_NOT_ENABLED');
  assert.strictEqual((await Ledger.recordObligation({ bizType: 'unknown', bizRef: 'x', pointKey: 'p', amountCents: 1 })).code, 'INVALID_PARAMS');
});

test('voidObligation 冲销未发放；已付必须人工追回', async () => {
  let row = obligationRow();
  reset([{ match: /SELECT id, status FROM payout_obligations/, fn: () => [[row], []] },
    { match: /UPDATE payout_obligations SET status = \? WHERE id = \? AND status <> \?/, fn: () => [{ affectedRows: 1 }, []] }]);
  const r = await Ledger.voidObligation({ bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery' });
  assert.deepStrictEqual(r, { ok: true, status: 'void' });
  row = obligationRow({ status: 'paid' });
  const paid = await Ledger.voidObligation({ bizType: 'loading_fee', bizRef: '990075', pointKey: '990075:2:delivery' });
  assert.strictEqual(paid.code, 'ALREADY_PAID_MANUAL_RECOVERY');
});

test('createPayoutOrder 金额不符 / 幂等键异参 / 成功 claim', async () => {
  const rows = [obligationRow()];
  reset([
    { match: /FROM payout_orders WHERE request_no = \? LIMIT 1/, fn: () => [[], []] },
    { match: /FROM payout_obligations WHERE id IN/, fn: () => [rows, []] },
    { match: /INSERT INTO payout_orders/, fn: () => [{ insertId: 9 }, []] },
    { match: /UPDATE payout_obligations SET status = \? WHERE id IN/, fn: () => [{ affectedRows: 1 }, []] },
  ]);
  const base = {
    requestNo: 'REQ1', outBillNo: 'XYPAY1', obligationIds: [1], amountCents: 1000,
    brandTenantId: 76, receiver: { type: 'authorization_id', ref: 'AUTH1' },
  };
  assert.strictEqual((await Ledger.createPayoutOrder({ ...base, amountCents: 999 })).code, 'AMOUNT_MISMATCH');
  const ok = await Ledger.createPayoutOrder(base);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.dry_run, true);
  const sqls = captured.map(c => c.sql).join(' ');
  assert.ok(sqls.includes('UPDATE payout_obligations SET status = ? WHERE id IN'));
});

test('closeByNotify SUCCESS 关账、FAILED 回退 payable、重复回执幂等', async () => {
  let order = { id: 9, obligation_ids: '[1]', amount_cents: 1000, state: 'created', dry_run: 1 };
  reset([
    { match: /FROM payout_orders\s+WHERE out_bill_no = \? LIMIT 1 FOR UPDATE/, fn: () => [[order], []] },
    { match: /UPDATE payout_orders SET state = \?/, fn: () => [{ affectedRows: 1 }, []] },
    { match: /UPDATE payout_obligations SET status = \? WHERE id IN/, fn: () => [{ affectedRows: 1 }, []] },
  ]);
  const ok = await Ledger.closeByNotify({ out_bill_no: 'XYPAY1', state: 'SUCCESS' });
  assert.strictEqual(ok.state, 'success');
  const failed = await Ledger.closeByNotify({ out_bill_no: 'XYPAY1', state: 'FAILED' });
  assert.strictEqual(failed.state, 'failed');
  order = { ...order, state: 'success' };
  const dup = await Ledger.closeByNotify({ out_bill_no: 'XYPAY1', state: 'SUCCESS' });
  assert.strictEqual(dup.duplicate, true);
  assert.strictEqual((await Ledger.closeByNotify({})).code, 'INVALID_NOTIFY_PAYLOAD');
});

test('summarize 返回两账本分组摘要', async () => {
  reset([{ match: /GROUP BY status/, fn: () => [[{ status: 'payable', n: 2, total: 2000 }], []] },
    { match: /GROUP BY state, dry_run/, fn: () => [[{ state: 'created', dry_run: 1, n: 1, total: 1000 }], []] }]);
  const r = await Ledger.summarize(76);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.obligations[0].status, 'payable');
  assert.strictEqual(r.orders[0].state, 'created');
});
