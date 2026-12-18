/**
 * test/mch-transfer-endpoint-split.test.js —— A2 甲：出金端点分流与同步关账判据
 *
 * 覆盖：resolveTransferEndpoint 二选一、buildRequestBody 按端点组装（notify_url 差异）、
 *       callWechatAPI 签名 path 与实际请求 path 同源（POST + GET）、非法 path fail-closed、
 *       免确认端点真实出金 SUCCESS 同步关账 + 已付出站、dry_run / 非 SUCCESS / openid 不误关账。
 * 运行：node --test test/mch-transfer-endpoint-split.test.js
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tenantPath = require.resolve('../backend/middleware/tenant');
let activeConnection = null;
let handlers = [];
const captured = [];
const baseConnection = () => ({
  execute: async (sql, params) => {
    captured.push({ sql, params });
    for (const h of handlers) if (h.match.test(sql)) return h.fn(sql, params);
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

const Transfer = require('../backend/services/MchTransferService');
const Closer = require('../backend/services/PayoutIssuedCloser');
const Ledger = require('../backend/services/PayoutLedgerService');
const Notifier = require('../backend/services/webhook/SaasPayoutNotifier');
const SRC = fs.readFileSync(path.join(ROOT, 'backend/services/MchTransferService.js'), 'utf8');

function reset(list = []) {
  handlers = list;
  captured.length = 0;
  activeConnection = baseConnection();
}

const cfg = {
  app_id: 'wx8337b2680ffdd7c8',
  transfer_scene_id: '1009',
  transfer_notify_url: 'https://api.ifyes.top/api/v1/payments/wechat/transfer-notify',
};
const base = { outBillNo: 'XYPAY1', amountCents: 1000, remark: '装卸搬运费' };

// ── 1. 端点分流 ─────────────────────────────────────────────────
test('E1 resolveTransferEndpoint 二选一且端点常量与官方文档一致', () => {
  const byAuth = Transfer.resolveTransferEndpoint({ type: 'authorization_id', ref: 'A1' });
  assert.equal(byAuth.urlPath, '/v3/fund-app/mch-transfer/transfer-bills/transfer');
  assert.equal(byAuth.needsNotifyUrl, false);
  assert.equal(byAuth.field, 'authorization_id');
  const byOpenid = Transfer.resolveTransferEndpoint({ type: 'openid', ref: 'oXXX' });
  assert.equal(byOpenid.urlPath, '/v3/fund-app/mch-transfer/transfer-bills');
  assert.equal(byOpenid.needsNotifyUrl, true);
  assert.equal(Transfer.resolveTransferEndpoint({ type: 'phone', ref: 'x' }), null);
  assert.equal(Transfer.resolveTransferEndpoint({ type: 'authorization_id' }), null);
});

test('E2 buildRequestBody：免确认端点不含 notify_url/openid，用户确认端点必带 notify_url', () => {
  const byAuth = Transfer.buildRequestBody(cfg, {
    ...base, receiver: { type: 'authorization_id', ref: 'A1' },
  });
  assert.equal(byAuth.authorization_id, 'A1');
  assert.ok(!('openid' in byAuth));
  assert.ok(!('notify_url' in byAuth), '免确认端点官方无 notify_url 参数');
  const byOpenid = Transfer.buildRequestBody(cfg, {
    ...base, receiver: { type: 'openid', ref: 'oXXX' },
  });
  assert.equal(byOpenid.openid, 'oXXX');
  assert.ok(!('authorization_id' in byOpenid));
  assert.equal(byOpenid.notify_url, cfg.transfer_notify_url);
  assert.equal(Transfer.buildRequestBody({ ...cfg, transfer_notify_url: '' }, {
    ...base, receiver: { type: 'openid', ref: 'oXXX' },
  }), null);
  assert.equal(Transfer.buildRequestBody(cfg, { ...base }), null);
});

// ── 2. 签名 path 与实际请求同源 ──────────────────────────────────
function withHttpsStub(fn) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  let seen = null;
  const orig = https.request;
  https.request = (options, cb) => {
    seen = { options, body: '' };
    const req = {
      on: () => req,
      setTimeout: () => req,
      destroy: () => {},
      write: (s) => { seen.body = s; },
      end: () => {
        const res = {
          statusCode: 200,
          on: (ev, f) => {
            if (ev === 'data') f('{"state":"SUCCESS"}');
            if (ev === 'end') f();
            return res;
          },
        };
        cb(res);
      },
    };
    return req;
  };
  const restore = () => { https.request = orig; };
  return Promise.resolve(fn({ privateKey: pem, publicKey, seen: () => seen })).finally(restore);
}

test('E3 callWechatAPI POST 免确认端点：签名串 path == 请求 path，可验签', async () => {
  await withHttpsStub(async ({ privateKey, publicKey, seen }) => {
    const config = { privateKey, mch_id: '1623979720', serial_no: 'S1', app_id: cfg.app_id };
    const r = await Transfer.callWechatAPI(config, {
      method: 'POST',
      urlPath: Transfer.URL_PATH_AUTHORIZED_TRANSFER,
      requestBody: { authorization_id: 'A1' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.state, 'SUCCESS');
    const s = seen();
    assert.equal(s.options.path, Transfer.URL_PATH_AUTHORIZED_TRANSFER);
    const auth = s.options.headers.Authorization;
    const ts = Number((auth.match(/timestamp="(\d+)"/) || [])[1]);
    const nonce = (auth.match(/nonce_str="([^"]+)"/) || [])[1];
    const sig = (auth.match(/signature="([^"]+)"/) || [])[1];
    const message = `POST\n${s.options.path}\n${ts}\n${nonce}\n${s.body}\n`;
    assert.ok(crypto.createVerify('RSA-SHA256').update(message)
      .verify(publicKey, Buffer.from(sig, 'base64')));
    assert.equal(JSON.parse(s.body).authorization_id, 'A1');
  });
});

test('E4 callWechatAPI GET 授权查询：空 body 签名串以换行结尾，不写 body', async () => {
  await withHttpsStub(async ({ privateKey, publicKey, seen }) => {
    const config = { privateKey, mch_id: '1623979720', serial_no: 'S1', app_id: cfg.app_id };
    const urlPath = Transfer.URL_PATH_AUTH_QUERY + 'XYAUTH1';
    await Transfer.callWechatAPI(config, { method: 'GET', urlPath, requestBody: null });
    const s = seen();
    assert.equal(s.options.method, 'GET');
    assert.equal(s.options.path, urlPath);
    assert.equal(s.body, '');
    const auth = s.options.headers.Authorization;
    const ts = Number((auth.match(/timestamp="(\d+)"/) || [])[1]);
    const nonce = (auth.match(/nonce_str="([^"]+)"/) || [])[1];
    const sig = (auth.match(/signature="([^"]+)"/) || [])[1];
    assert.ok(crypto.createVerify('RSA-SHA256')
      .update(`GET\n${urlPath}\n${ts}\n${nonce}\n\n`)
      .verify(publicKey, Buffer.from(sig, 'base64')));
  });
});

test('E5 callWechatAPI 非法 path fail-closed，executeTransfer 用 endpoint.urlPath 调用', async () => {
  await assert.rejects(() => Transfer.callWechatAPI({}, { urlPath: '/evil' }), /INVALID_URL_PATH/);
  assert.match(SRC, /callWechatTransferAPI\(config, requestBody, endpoint\.urlPath\)/);
  assert.match(SRC, /const endpoint = resolveTransferEndpoint\(receiver\)/);
});

// ── 3. 免确认端点同步关账 ───────────────────────────────────────
test('E6 免确认 SUCCESS：同步 closeByNotify + 已付出站；dry_run / 非 SUCCESS / openid 不误关', async () => {
  const calls = { close: [], notify: [] };
  const origClose = Ledger.closeByNotify;
  const origNotify = Notifier.notifyPaid;
  Ledger.closeByNotify = async p => { calls.close.push(p); return { ok: true, state: 'success', pointKeys: ['990075:2:delivery'] }; };
  Notifier.notifyPaid = async p => { calls.notify.push(p); return { ok: true }; };
  try {
    reset();
    const dry = await Closer.recordAndClose({ dry_run: true }, 'XYPAY1');
    assert.equal(dry.reason, 'DRY_RUN');
    assert.equal(calls.close.length, 0);

    const wait = await Closer.recordAndClose({
      dry_run: false, endpoint: Transfer.URL_PATH_TRANSFER, state: 'ACCEPTED',
    }, 'XYPAY1');
    assert.equal(wait.reason, 'WAIT_NOTIFY');
    assert.equal(calls.close.length, 0, 'openid 端点必须等回执，不得同步关账');

    const unexpected = await Closer.recordAndClose({
      dry_run: false, endpoint: Transfer.URL_PATH_AUTHORIZED_TRANSFER, state: 'ACCEPTED',
    }, 'XYPAY1');
    assert.equal(unexpected.code, 'UNEXPECTED_AUTHORIZED_STATE');
    assert.equal(calls.close.length, 0);

    const ok = await Closer.recordAndClose({
      dry_run: false, endpoint: Transfer.URL_PATH_AUTHORIZED_TRANSFER,
      state: 'SUCCESS', transfer_bill_no: 'WXBILL1',
    }, 'XYPAY1');
    assert.equal(ok.ok, true);
    assert.equal(calls.close.length, 1);
    assert.equal(calls.close[0].state, 'SUCCESS');
    assert.equal(calls.close[0].transfer_bill_no, 'WXBILL1');
    assert.equal(calls.notify.length, 1);
    assert.deepEqual(calls.notify[0].pointKeys, ['990075:2:delivery']);
    // 凭证落库时免确认路径只写中间态，由 closeByNotify 统一推进小写 success
    const issuedCalls = captured.filter(c => c.sql.includes('UPDATE payout_orders SET transfer_bill_no'));
    assert.equal(issuedCalls.length, 3, '三次真实出金各落一次凭证');
    assert.ok(issuedCalls[0].params.includes('ACCEPTED'), 'openid 路径沿用水印状态');
    assert.ok(issuedCalls[2].params.includes('processing'), '免确认路径只写中间态');
  } finally {
    Ledger.closeByNotify = origClose;
    Notifier.notifyPaid = origNotify;
  }
});
