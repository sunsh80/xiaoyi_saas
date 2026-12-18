// backend/services/PayoutLedgerService.js
/**
 * 小蚁侧通用发放账本（P2-6d X1，dry_run 不碰真钱）
 *
 * 语义（工作区《装卸费分账链-设计与TODO.md》§7.2/§7.4）：
 *   · payout_obligations：一条 = 一个业务应付点，装卸费只是 biz_type 的第一条业务线；
 *     point_key 与 SaaS loading_fee_points.point_key 同构，是跨侧「占用/已付」事实源；
 *   · payout_orders：一次商家转账一行，request_no / out_bill_no 双唯一；
 *   · Stripe 幂等契约：同一 request_no 换参数 = IDEMPOTENCY_PARAM_MISMATCH，不静默回放；
 *   · SYSTEM_ERROR / 微信重试：原 out_bill_no 重试，禁止换号；
 *   · 通道：payout_channel 默认 xiaoyi；saas_legacy 仅供按品牌人工开启的应急通道，
 *     本服务遇到非 xiaoyi 一律 fail-closed（§7.7 的四个前置未齐前不得发放）。
 *
 * 纪律：参数化 SQL、连接 finally release、脏值返回可判定结果、不打印 PII。
 */
'use strict';

const { getTenantConnection } = require('../middleware/tenant');

const BIZ_TYPES = ['loading_fee'];
const CHANNEL_XIAOYI = 'xiaoyi';
const STATUS = {
  PAYABLE: 'payable',
  CLAIMED: 'claimed',
  PAID: 'paid',
  VOID: 'void',
};

async function getConnection() {
  const pool = getTenantConnection('global');
  return await pool.getConnection();
}

async function writeAudit(connection, eventType, data) {
  try {
    const keys = Array.isArray(data && data.pointKeys) ? JSON.stringify(data.pointKeys) : null;
    await connection.execute(
      `INSERT INTO payout_audit (event_type, request_no, out_bill_no, point_keys, detail)
       VALUES (?, ?, ?, ?, ?)`,
      [eventType, (data && data.requestNo) || null, (data && data.outBillNo) || null, keys,
        (data && data.detail) ? String(data.detail).slice(0, 2000) : null]
    );
  } catch {
    // 审计失败不阻断主流程，但由调用方的对账脚本兜底发现
  }
}

/**
 * X2b 身份绑定（逐点独立）：下单即挂应付（无身份），该点完成回传后再推一次 identity 更新。
 * 只允许「从空到非空」补齐；已有不同值一律拒绝，防止一个点被改派给另一伙人。
 * 已 paid / void 的点身份锁定，不再接受更新（已付人工追回，§7.7）。
 */
async function bindIdentityOnConnection(connection, row, params) {
  const { workerUserId, workerOpenid, authorizationId, sourceEventId,
    authorizationBrandTenantId } = params || {};
  // ⑪ A：授权单号是商户号维度，不允许把 A 品牌授权单号绑到 B 品牌的点。
  // 品牌事实源是本条 obligation 自己，不接受通知方声明的品牌（payment-merchant-routing 红线）。
  if (authorizationId && authorizationBrandTenantId != null
      && Number(row.brand_tenant_id) > 0
      && Number(authorizationBrandTenantId) !== Number(row.brand_tenant_id)) {
    return { ok: false, code: 'IDENTITY_BRAND_MISMATCH', status: 409 };
  }
  const updates = [];
  const args = [];
  const fields = [
    ['worker_user_id', workerUserId || null],
    ['worker_openid', workerOpenid || null],
    ['authorization_id', authorizationId || null],
    ['source_event_id', sourceEventId || null],
  ];
  for (const [col, value] of fields) {
    if (value === null || value === undefined) continue;
    const current = row[col];
    if (current === null || current === undefined || current === '') {
      updates.push(`${col} = ?`);
      args.push(value);
    } else if (String(current) !== String(value)) {
      return { ok: false, code: 'IDENTITY_CONFLICT', status: 409 };
    }
  }
  if (!updates.length) return { ok: true, changed: false };
  if (row.status === STATUS.PAID || row.status === STATUS.VOID) {
    return { ok: false, code: 'IDENTITY_LOCKED', status: 409 };
  }
  try {
    await connection.execute(
      `UPDATE payout_obligations SET ${updates.join(', ')} WHERE id = ?`,
      [...args, row.id]
    );
    await writeAudit(connection, 'obligation.identity', {
      pointKeys: [row.point_key], detail: `bound=${updates.length}`,
    });
    return { ok: true, changed: true };
  } catch (e) {
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  }
}

/** 独立身份通知入口（SaaS `order.loading.payable.identity` 事件调用） */
async function bindObligationIdentity(params) {
  const { bizType, bizRef, pointKey, workerUserId, workerOpenid, authorizationId,
    sourceEventId, authorizationBrandTenantId } = params || {};
  if (!bizType || !bizRef || !pointKey) {
    return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  }
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT id, biz_ref, point_key, status, worker_user_id, worker_openid,
              authorization_id, source_event_id, brand_tenant_id
       FROM payout_obligations WHERE biz_type = ? AND biz_ref = ? AND point_key = ? LIMIT 1`,
      [bizType, bizRef, pointKey]
    );
    if (!rows.length) return { ok: false, code: 'OBLIGATION_NOT_FOUND', status: 404 };
    return await bindIdentityOnConnection(connection, rows[0], {
      workerUserId, workerOpenid, authorizationId, sourceEventId,
      authorizationBrandTenantId,
    });
  } catch (e) {
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * 落一条业务应付单（SaaS 应付通知 / 小蚁完单上报触发）。
 * 同 point_key 重复：参数一致 → duplicate 回放；参数不一致 → 409 语义（幂等键误用）。
 * X2b：重复投递允许「从空到非空」补齐工人身份（该点干完活才有身份）。
 */
async function recordObligation(params) {
  const {
    bizType, bizRef, pointKey, workerUserId, workerOpenid, authorizationId,
    amountCents, brandTenantId, payoutChannel, sourceEventId,
  } = params || {};
  if (!BIZ_TYPES.includes(bizType) || !bizRef || !pointKey || !(Number(amountCents) > 0)) {
    return { ok: false, code: 'INVALID_PARAMS' };
  }
  const channel = payoutChannel || CHANNEL_XIAOYI;
  if (channel !== CHANNEL_XIAOYI) {
    return { ok: false, code: 'CHANNEL_NOT_ENABLED', status: 403 };
  }
  const connection = await getConnection();
  try {
    const [existing] = await connection.execute(
      `SELECT id, biz_ref, point_key, amount_cents, worker_user_id, worker_openid,
              authorization_id, source_event_id, brand_tenant_id, payout_channel, status
       FROM payout_obligations WHERE biz_type = ? AND biz_ref = ? AND point_key = ? LIMIT 1`,
      [bizType, bizRef, pointKey]
    );
    if (existing.length) {
      const row = existing[0];
      const same = Number(row.amount_cents) === Number(amountCents)
        && Number(row.brand_tenant_id) === Number(brandTenantId)
        && row.payout_channel === channel;
      if (!same) return { ok: false, code: 'IDEMPOTENCY_PARAM_MISMATCH', status: 409 };
      // X2b：下单即通知（无身份挂账），完成回传后同一 point_key 再推一次带身份的通知。
      // 同键同参仍属幂等回放，但允许「从空到非空」补齐身份（只补不改，防身份错配）。
      const bound = await bindIdentityOnConnection(connection, row, {
        workerUserId, workerOpenid, authorizationId, sourceEventId,
      });
      if (!bound.ok) return bound;
      return { ok: true, duplicate: true, id: row.id, status: row.status, identityBound: bound.changed };
    }
    const [result] = await connection.execute(
      `INSERT INTO payout_obligations
       (biz_type, biz_ref, point_key, worker_user_id, worker_openid, authorization_id,
        amount_cents, brand_tenant_id, payout_channel, source_event_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [bizType, bizRef, pointKey, workerUserId || null, workerOpenid || null,
        authorizationId || null, amountCents, brandTenantId, channel, sourceEventId || null, STATUS.PAYABLE]
    );
    await writeAudit(connection, 'obligation.record', {
      pointKeys: [pointKey], detail: `biz_type=${bizType}, biz_ref=${bizRef}`,
    });
    return { ok: true, id: result.insertId, status: STATUS.PAYABLE };
  } catch (e) {
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/** 冲销（SaaS 退券通知）：未发放的置 void；已发放的必须人工追回，不自动反转已付事实 */
async function voidObligation(params) {
  const { bizType, bizRef, pointKey } = params || {};
  if (!bizType || !bizRef || !pointKey) return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT id, status FROM payout_obligations
       WHERE biz_type = ? AND biz_ref = ? AND point_key = ? LIMIT 1`,
      [bizType, bizRef, pointKey]
    );
    if (!rows.length) return { ok: false, code: 'OBLIGATION_NOT_FOUND', status: 404 };
    if (rows[0].status === STATUS.PAID) {
      return { ok: false, code: 'ALREADY_PAID_MANUAL_RECOVERY', status: 409 };
    }
    await connection.execute(
      `UPDATE payout_obligations SET status = ? WHERE id = ? AND status <> ?`,
      [STATUS.VOID, rows[0].id, STATUS.PAID]
    );
    await writeAudit(connection, 'obligation.void', {
      pointKeys: [pointKey], detail: `biz_ref=${bizRef}`,
    });
    return { ok: true, status: STATUS.VOID };
  } catch (e) {
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * 生成发放单（X1 dry_run 演练入口）：校验 request_no 幂等、金额按分精确比对、
 * 点数与声明一致，然后把 obligation 从 payable 置 claimed（跨侧占用事实）。
 */
async function createPayoutOrder(params) {
  const { requestNo, outBillNo, obligationIds, amountCents, brandTenantId, receiver, payoutChannel, dryRun } = params || {};
  if (!requestNo || !outBillNo || !Array.isArray(obligationIds) || !obligationIds.length
    || !(Number(amountCents) > 0) || !receiver || !receiver.type || !receiver.ref) {
    return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  }
  if (receiver.type !== 'authorization_id' && receiver.type !== 'openid') {
    return { ok: false, code: 'INVALID_RECEIVER_TYPE', status: 400 };
  }
  const channel = payoutChannel || CHANNEL_XIAOYI;
  if (channel !== CHANNEL_XIAOYI) {
    return { ok: false, code: 'CHANNEL_NOT_ENABLED', status: 403 };
  }
  const connection = await getConnection();
  try {
    await connection.beginTransaction();
    const [existing] = await connection.execute(
      `SELECT request_no, amount_cents, out_bill_no, state, dry_run
       FROM payout_orders WHERE request_no = ? LIMIT 1`,
      [requestNo]
    );
    if (existing.length) {
      await connection.rollback();
      const row = existing[0];
      if (Number(row.amount_cents) !== Number(amountCents) || row.out_bill_no !== outBillNo) {
        return { ok: false, code: 'IDEMPOTENCY_PARAM_MISMATCH', status: 409 };
      }
      return { ok: true, duplicate: true, state: row.state, dry_run: !!row.dry_run };
    }
    const marks = obligationIds.map(() => '?').join(',');
    const sql = 'SELECT id, point_key, amount_cents, brand_tenant_id, payout_channel, status, '
      + 'worker_openid, authorization_id '
      + 'FROM payout_obligations WHERE id IN (' + marks + ') FOR UPDATE';
    const [rows] = await connection.execute(sql, obligationIds);
    if (rows.length !== obligationIds.length) {
      await connection.rollback();
      return { ok: false, code: 'OBLIGATION_IDS_NOT_FOUND', status: 409 };
    }
    let sum = 0;
    for (const row of rows) {
      if (row.status !== STATUS.PAYABLE || row.payout_channel !== channel
        || Number(row.brand_tenant_id) !== Number(brandTenantId)) {
        await connection.rollback();
        return { ok: false, code: 'OBLIGATION_NOT_PAYABLE_OR_CHANNEL_MISMATCH', status: 409 };
      }
      // X2b「干完就给钱、没干活不发钱」：身份由该点完成回传时的 identity 更新决定，
      // 不允许调用方凭空指定收款人；且 receiver.ref 必须等于账本已绑定的身份。
      if (!row.worker_openid && !row.authorization_id) {
        await connection.rollback();
        return { ok: false, code: 'IDENTITY_NOT_BOUND', status: 409 };
      }
      const expectedRef = receiver.type === 'authorization_id' ? row.authorization_id : row.worker_openid;
      if (!expectedRef || String(expectedRef) !== String(receiver.ref)) {
        await connection.rollback();
        return { ok: false, code: 'RECEIVER_IDENTITY_MISMATCH', status: 409 };
      }
      sum += Number(row.amount_cents);
    }
    if (sum !== Number(amountCents)) {
      await connection.rollback();
      return { ok: false, code: 'AMOUNT_MISMATCH', status: 409 };
    }
    const [result] = await connection.execute(
      `INSERT INTO payout_orders
       (request_no, out_bill_no, obligation_ids, amount_cents, brand_tenant_id,
        payout_channel, receiver_type, receiver_ref, state, dry_run)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [requestNo, outBillNo, JSON.stringify(obligationIds), amountCents, brandTenantId,
        channel, receiver.type, receiver.ref, 'created', dryRun === false ? 0 : 1]
    );
    const updateSql = 'UPDATE payout_obligations SET status = ? WHERE id IN (' + marks + ')';
    await connection.execute(updateSql, [STATUS.CLAIMED, ...obligationIds]);
    await writeAudit(connection, 'order.create', {
      requestNo, outBillNo,
      pointKeys: rows.map(r => r.point_key),
      detail: `obligation_ids=${JSON.stringify(obligationIds)}`,
    });
    await connection.commit();
    return { ok: true, id: result.insertId, dry_run: dryRun !== false, state: 'created' };
  } catch (e) {
    try { await connection.rollback(); } catch { /* 已回滚 */ }
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * 微信回执关账（MCHTRANSFER.BILL.FINISHED 解密后的明文）。
 * state=SUCCESS → 单与 obligation 均关为已付；FAILED → obligation 回退 payable 可重试。
 * 幂等：已 success 的单重复回执直接 duplicate 回放。
 */
async function closeByNotify(payload) {
  const { out_bill_no, state, transfer_bill_no } = payload || {};
  if (!out_bill_no || !state) return { ok: false, code: 'INVALID_NOTIFY_PAYLOAD', status: 400 };
  const connection = await getConnection();
  try {
    await connection.beginTransaction();
    const [orders] = await connection.execute(
      `SELECT id, obligation_ids, amount_cents, state, dry_run FROM payout_orders
       WHERE out_bill_no = ? LIMIT 1 FOR UPDATE`,
      [out_bill_no]
    );
    if (!orders.length) {
      await connection.rollback();
      return { ok: false, code: 'PAYOUT_ORDER_NOT_FOUND', status: 404 };
    }
    const order = orders[0];
    if (order.state === 'success') {
      await connection.rollback();
      return { ok: true, duplicate: true, state: 'success' };
    }
    const ids = (() => {
      try { return JSON.parse(order.obligation_ids || '[]'); } catch { return []; }
    })();
    // X2b 四态状态机（与 SaaS wechatTransferNotify 的 SUCCESS / WAIT_USER_CONFIRM /
    // FAILED / CANCELLED 口径对齐）：WAIT_USER_CONFIRM 是「等用户确认收款」，
    // 既不能关为已付、也不能退回 payable（否则该点可被二次 claim → 重复出金）。
    const isSuccess = state === 'SUCCESS';
    const isTerminalFailure = state === 'FAILED' || state === 'CANCELLED';
    const nextState = isSuccess ? 'success' : (isTerminalFailure ? 'failed' : 'processing');
    await connection.execute(
      `UPDATE payout_orders SET state = ?, notify_payload = ? WHERE id = ?`,
      [nextState, JSON.stringify({ out_bill_no, state, transfer_bill_no: transfer_bill_no || '' }), order.id]
    );
    // ③ 已付事实出站：关账时把已付点的 point_key 取出来，交给调用方在 ACK 后推给 SaaS。
    // 只查、不发、不改变事务边界 —— 出站失败绝不回滚已关账的 paid 状态。
    let pointKeys = [];
    if (ids.length && isSuccess) {
      const keyMarks = ids.map(() => '?').join(',');
      const [keyRows] = await connection.execute(
        'SELECT point_key FROM payout_obligations WHERE id IN (' + keyMarks + ')',
        ids
      );
      pointKeys = keyRows.map(r => r.point_key).filter(Boolean);
    }
    if (ids.length && (isSuccess || isTerminalFailure)) {
      const marks = ids.map(() => '?').join(',');
      const sql = 'UPDATE payout_obligations SET status = ? WHERE id IN (' + marks + ')';
      await connection.execute(sql, [isSuccess ? STATUS.PAID : STATUS.PAYABLE, ...ids]);
    }
    await writeAudit(connection, 'order.close', {
      requestNo: null, outBillNo: out_bill_no,
      pointKeys, detail: `state=${state}, next=${nextState}, transfer_bill_no=${transfer_bill_no || ''}`,
    });
    await connection.commit();
    return {
      ok: true, state: nextState, pending: !isSuccess && !isTerminalFailure,
      outBillNo: out_bill_no, pointKeys,
    };
  } catch (e) {
    try { await connection.rollback(); } catch { /* 已回滚 */ }
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * X3 前置凭证：真实出金发起成功后落微信单据号与确认收款所需 package_info。
 * 只更新 dry_run=0 的发放单；失败由调用方记日志告警（钱已发出，不得因此回滚）。
 */
async function recordTransferIssued(params) {
  const { outBillNo, transferBillNo, packageInfo, state, wxState } = params || {};
  if (!outBillNo) return { ok: false, code: 'INVALID_PARAMS', status: 400 };
  const connection = await getConnection();
  try {
    const [r] = await connection.execute(
      `UPDATE payout_orders SET transfer_bill_no = ?, package_info = ?, wx_state = ?, state = ?
       WHERE out_bill_no = ? AND dry_run = 0`,
      [transferBillNo || '', packageInfo || '', wxState || state || '', state || 'processing', outBillNo]
    );
    await writeAudit(connection, 'order.issued', {
      outBillNo, pointKeys: [],
      detail: `transfer_bill_no=${transferBillNo || ''}, state=${state || ''}`,
    });
    return { ok: true, changed: r && r.affectedRows ? r.affectedRows : 0 };
  } catch (e) {
    return { ok: false, code: 'LEDGER_UNAVAILABLE', status: 503, message: e.message };
  } finally {
    connection.release();
  }
}

/**
 * 按跨侧业务键取单条应付（X3a 自动发放用）：identity 通知只带 biz_ref/point_key，
 * 发放服务据此派生 out_bill_no / 收款人 / 金额 / 品牌租户，禁止调用方指定。
 * 只读；查不到或库不可用一律返回 null（fail-closed）。
 */
async function getObligationByPoint(params) {
  const { bizType, bizRef, pointKey } = params || {};
  if (!bizType || !bizRef || !pointKey) return null;
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT id, biz_type, biz_ref, point_key, amount_cents, brand_tenant_id,
              authorization_id, worker_openid, worker_user_id, payout_channel, status
       FROM payout_obligations WHERE biz_type = ? AND biz_ref = ? AND point_key = ? LIMIT 1`,
      [bizType, bizRef, pointKey]
    );
    return rows.length ? rows[0] : null;
  } catch {
    return null;
  } finally {
    connection.release();
  }
}

/** 按 id 取单条应付（供 requestPayout 计算按点幂等的 out_bill_no） */
async function getObligation(id) {
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT id, biz_type, biz_ref, point_key, amount_cents, brand_tenant_id,
              authorization_id, worker_openid, payout_channel, status
       FROM payout_obligations WHERE id = ? LIMIT 1`,
      [id]
    );
    return rows.length ? rows[0] : null;
  } catch {
    return null;
  } finally {
    connection.release();
  }
}

/** 对账摘要：各状态 obligation 计数/金额 + 发放单计数/金额 */
/**
 * 方案 1：按工人列出可提现的应付点（记账不发）。
 * 只从账本取数：金额是整数分、品牌是 obligation 自己的 brand_tenant_id，
 * 不接受调用方传金额或商户号；worker_user_id 是唯一过滤维度。
 */
async function listPayableByWorker(params) {
  const { workerUserId, limit = 500 } = params || {};
  const n = Number(workerUserId);
  if (!(n > 0)) return [];
  const safeLimit = Math.min(Math.max(Math.floor(Number(limit)) || 500, 1), 500);
  const connection = await getConnection();
  try {
    const [rows] = await connection.execute(
      `SELECT id, biz_type, biz_ref, point_key, amount_cents, brand_tenant_id,
              payout_channel, worker_user_id, authorization_id, worker_openid, status
       FROM payout_obligations
       WHERE worker_user_id = ? AND status = ? AND payout_channel = ?
         AND ((authorization_id IS NOT NULL AND authorization_id <> '')
              OR (worker_openid IS NOT NULL AND worker_openid <> ''))
       ORDER BY brand_tenant_id ASC, id ASC LIMIT ${safeLimit}`,
      [n, STATUS.PAYABLE, CHANNEL_XIAOYI]
    );
    return rows || [];
  } catch {
    return [];
  } finally {
    connection.release();
  }
}

async function summarize(brandTenantId) {
  const connection = await getConnection();
  try {
    const [obligations] = await connection.execute(
      `SELECT status, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total
       FROM payout_obligations WHERE brand_tenant_id = ? GROUP BY status`,
      [brandTenantId]
    );
    const [orders] = await connection.execute(
      `SELECT state, dry_run, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total
       FROM payout_orders WHERE brand_tenant_id = ? GROUP BY state, dry_run`,
      [brandTenantId]
    );
    return { ok: true, obligations, orders, brandTenantId };
  } catch (e) {
    return { ok: false, code: 'LEDGER_UNAVAILABLE', message: e.message };
  } finally {
    connection.release();
  }
}

module.exports = {
  recordObligation,
  bindObligationIdentity,
  voidObligation,
  createPayoutOrder,
  closeByNotify,
  recordTransferIssued,
  getObligation,
  getObligationByPoint,
  listPayableByWorker,
  summarize,
  BIZ_TYPES,
  CHANNEL_XIAOYI,
  STATUS,
};
