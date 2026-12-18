// backend/services/PayoutDispatchQueue.js
/**
 * P2-6d X3b：异步发放调度队列（仍 dry_run，不碰钱）
 *
 * 第一性原理：webhook 的契约是「投递确认」，不是「业务完成确认」。
 *   20:3x 拍板 A 方案后，入队触发点从 identity 通知改为工人提现：
 *   requestWorkerWithdrawal 写 payout.withdrawal.claim 认领后逐点 enqueue；
 *   identity 只绑身份、留在 payable。本模块只做进程内调度，
 *   不让微信 API 的 RT 进入 HTTP 响应链路。
 *
 * 三层解耦（详见设计文档 §7.11）：
 *   持久层：payout_obligations 状态机 + AUTO-<out_bill_no> 幂等 + payout_audit（唯一事实源）
 *   调度层：本模块，FIFO 串行、按 request_no 去重、每任务超时、setImmediate 驱动 drain
 *   补偿层：scripts/retry-payout-auto.js + reconcile-mch-payouts.js 第 ⑥ 判据
 *
 * 借鉴的开源思路（经 GitHub 检索对比，不搬代码、不引依赖）：
 *   BullMQ 的 jobId 稳定幂等 + stalled 重投；p-queue 的 add 即返回 + 每任务 timeout；
 *   fastq 的 drain 驱动。见设计文档 §7.11 方案对比表。
 *
 * 红线：
 *   · enqueue 绝不 await 发放；超时不重试、不回滚、不换号（钱可能已发出）；
 *   · 内存队列崩溃即丢，正确性由账本 + 补偿扫描保证，队列只影响延迟；
 *   · 失败留痕由 issueByObligation 内部写 payout.auto.failed 审计，本模块只记统计/日志；
 *   · 统计与日志不落 openid 等 PII；
 *   · 全程 dry_run 由 MchTransferService 双开关控制，本模块不打开真实出金。
 */
'use strict';

const Transfer = require('./MchTransferService');
const Issuance = require('./PayoutIssuanceService');

const DEFAULT_TASK_TIMEOUT_MS = 15000;
const MAX_QUEUE_SIZE = 500;
const QUEUE_TASK_TIMEOUT = 'QUEUE_TASK_TIMEOUT';
const QUEUE_TASK_EXCEPTION = 'QUEUE_TASK_EXCEPTION';
const QUEUE_FULL = 'QUEUE_FULL';

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 每任务超时：超时只释放调度槽位，不取消底层发放（可能已出金），由幂等补偿兜底 */
function withTimeout(promise, ms) {
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, code: QUEUE_TASK_TIMEOUT, timedOut: true });
    }, ms);
    Promise.resolve(promise).then(
      value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, code: QUEUE_TASK_EXCEPTION, timedOut: false, message: String(err && err.message || err) });
      }
    );
  });
}

/**
 * 队列工厂：单测可注入 issuer / scheduler / taskTimeoutMs，不依赖真实 DB 与定时器。
 * @param {object} [options]
 * @returns {{enqueue:Function, drain:Function, stats:Function, snapshot:Function}}
 */
function createQueue(options = {}) {
  const issuer = options.issuer || (params => Issuance.issueByObligation(params));
  const schedule = options.scheduler || (fn => setImmediate(fn));
  const taskTimeoutMs = positiveInt(options.taskTimeoutMs, positiveInt(process.env.PAYOUT_QUEUE_TASK_TIMEOUT_MS, DEFAULT_TASK_TIMEOUT_MS));
  const maxSize = positiveInt(options.maxSize, MAX_QUEUE_SIZE);

  const queue = [];
  const inFlight = new Set(); // 排队 + 运行中，按 request_no 去重
  const counters = { enqueued: 0, drained: 0, failed: 0, timeouts: 0, duplicates: 0, rejected: 0 };
  let running = false;
  let scheduled = false;
  let runPromise = null;
  let lastResult = null;

  function resolveRequestNo(params) {
    const outBillNo = Transfer.resolveOutBillNo({
      bizType: params.bizType,
      bizRef: params.bizRef,
      pointKey: params.pointKey,
    });
    return outBillNo ? Issuance.resolveRequestNo(outBillNo) : null;
  }

  /** 立即返回、不 await 发放；重复 request_no 只回放标记，不重复入队 */
  function enqueue(params) {
    const input = params || {};
    const bizType = input.bizType || 'loading_fee';
    const bizRef = input.bizRef;
    const pointKey = input.pointKey;
    if (!bizRef || !pointKey) {
      counters.rejected++;
      return { queued: false, code: 'INVALID_PARAMS' };
    }
    const requestNo = resolveRequestNo({ bizType, bizRef, pointKey });
    if (!requestNo) {
      counters.rejected++;
      return { queued: false, code: 'OUT_BILL_NO_UNAVAILABLE' };
    }
    if (inFlight.has(requestNo)) {
      counters.duplicates++;
      return { queued: true, duplicate: true, request_no: requestNo };
    }
    if (queue.length >= maxSize) {
      counters.rejected++;
      return { queued: false, code: QUEUE_FULL, request_no: requestNo };
    }
    inFlight.add(requestNo);
    queue.push({
      requestNo,
      params: { bizType, bizRef, pointKey, trigger: 'queue' },
    });
    counters.enqueued++;
    if (!scheduled) {
      scheduled = true;
      schedule(() => {
        scheduled = false;
        drain().catch(() => {});
      });
    }
    // 回执不含 ok：避免被误读为「发放成功」，HTTP 响应体只表达投递确认
    return { queued: true, duplicate: false, request_no: requestNo };
  }

  /** 串行消费；若已有 drain 在跑，等它结束再续，直到队列为空 */
  async function drain() {
    if (running) {
      await runPromise;
      return queue.length ? drain() : snapshot();
    }
    running = true;
    runPromise = (async () => {
      try {
        while (queue.length) {
          const item = queue.shift();
          let result;
          try {
            result = await withTimeout(issuer(item.params), taskTimeoutMs);
          } catch (e) {
            result = { ok: false, code: QUEUE_TASK_EXCEPTION, timedOut: false, message: String(e && e.message || e) };
          }
          lastResult = { request_no: item.requestNo, ...result };
          counters.drained++;
          if (result && result.timedOut) {
            counters.timeouts++;
            console.error(`PayoutDispatchQueue: 任务超时（不重试不换号，走幂等补偿）request_no=${item.requestNo}`);
          }
          if (!result || !result.ok) counters.failed++;
          inFlight.delete(item.requestNo);
        }
      } finally {
        running = false;
      }
      return snapshot();
    })();
    return runPromise;
  }

  function snapshot() {
    return {
      ...counters,
      size: queue.length,
      in_flight: inFlight.size,
      running,
      last_result: lastResult,
      task_timeout_ms: taskTimeoutMs,
      max_size: maxSize,
    };
  }

  return { enqueue, drain, stats: snapshot, snapshot };
}

const defaultQueue = createQueue();

module.exports = {
  createQueue,
  enqueue: params => defaultQueue.enqueue(params),
  drain: () => defaultQueue.drain(),
  stats: () => defaultQueue.stats(),
  DEFAULT_TASK_TIMEOUT_MS,
  MAX_QUEUE_SIZE,
  QUEUE_TASK_TIMEOUT,
  QUEUE_TASK_EXCEPTION,
  QUEUE_FULL,
};
