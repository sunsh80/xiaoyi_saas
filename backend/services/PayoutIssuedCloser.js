// backend/services/PayoutIssuedCloser.js
/**
 * A2 甲配套：真实出金后的凭证落库 + 免确认端点同步关账。
 *
 * 微信官方差异（doc 4014399371）：/transfer-bills/transfer 请求参数无 notify_url，
 * 应答直接给 state=SUCCESS 终态，不会再发 MCHTRANSFER.BILL.FINISHED 回执。
 * 若不在此同步关账，payout_orders 停在 processing、payout_obligations 停在 claimed，
 * SaaS 侧 xiaoyi_payable_legs 也收不到「已付」出站 —— 两侧账实不符。
 *
 * 复用既有 closeByNotify 四态状态机（SUCCESS→paid / WAIT_USER_CONFIRM 不退回 payable），
 * 与回执路径同一事实源，不新增状态机；出站回写 SaaS 沿用 SaasPayoutNotifier。
 *
 * 纪律：钱已发出，任何凭证/关账失败都只告警留痕，绝不回滚、绝不抛到微信响应层。
 */
'use strict';

const MchTransferService = require('./MchTransferService');
const Ledger = require('./PayoutLedgerService');
const SaasPayoutNotifier = require('./webhook/SaasPayoutNotifier');

const AUTHORIZED_ENDPOINT = MchTransferService.URL_PATH_AUTHORIZED_TRANSFER;

async function recordAndClose(transfer, outBillNo) {
  if (!transfer || transfer.dry_run) {
    return { ok: true, skipped: true, reason: 'DRY_RUN' };
  }
  const authorized = transfer.endpoint === AUTHORIZED_ENDPOINT;
  try {
    const receipt = await Ledger.recordTransferIssued({
      outBillNo,
      transferBillNo: transfer.transfer_bill_no,
      packageInfo: transfer.package_info,
      // 免确认端点由 closeByNotify 统一推进为小写 success；此处只留中间态。
      state: authorized ? 'processing' : transfer.state,
    });
    if (!receipt.ok) {
      console.error('PayoutIssuedCloser: 凭证落库失败', receipt.code);
    }
  } catch (e) {
    console.error('PayoutIssuedCloser: 凭证落库异常（不回滚已发出的钱）', e.message);
  }
  if (!authorized) {
    return { ok: true, skipped: true, reason: 'WAIT_NOTIFY' };
  }
  if (transfer.state !== 'SUCCESS') {
    // 官方：200 但 state 非成功属非预期结果，须联系微信支付客服确认后再处理。
    return { ok: false, code: 'UNEXPECTED_AUTHORIZED_STATE', state: transfer.state || '' };
  }
  let closed;
  try {
    closed = await Ledger.closeByNotify({
      out_bill_no: outBillNo,
      state: 'SUCCESS',
      transfer_bill_no: transfer.transfer_bill_no || '',
    });
  } catch (e) {
    console.error('PayoutIssuedCloser: 免确认出金同步关账异常', e.message);
    return { ok: false, code: 'CLOSE_BY_ISSUED_FAILED' };
  }
  if (!closed.ok) {
    console.error('PayoutIssuedCloser: 免确认出金同步关账失败', closed.code);
    return closed;
  }
  if (closed.state === 'success' && closed.pointKeys && closed.pointKeys.length) {
    SaasPayoutNotifier.notifyPaid({ outBillNo, pointKeys: closed.pointKeys })
      .catch(err => {
        console.error('PayoutIssuedCloser: paid notify 异常（由对账补偿）', err.message);
      });
  }
  return closed;
}

module.exports = { recordAndClose, AUTHORIZED_ENDPOINT };
