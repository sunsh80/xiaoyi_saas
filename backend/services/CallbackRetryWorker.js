// backend/services/CallbackRetryWorker.js
/**
 * T3.3 回调重投扫描器
 *
 * 第一性原理：回调是 at-least-once，失败必须留痕 + 重投，否则第三方永远收不到事件。
 * 本模块是「账本即队列」的调度层：
 *   持久层：order_callbacks（pending + next_retry_at <= NOW()）
 *   调度层：本模块，定时扫描 + 逐条投递 + 退避由 StatusCallbackService.deliver 写回
 *   补偿层：管理 API 可查失败回调、手动重放（T6）
 *
 * 借鉴 PayoutDispatchQueue 的工厂模式（scheduler 可注入，单测不依赖真实定时器）。
 * 纪律：
 *   - 不并发投递同一条（扫描时先取一批，顺序处理）；
 *   - 单条异常不影响其余；
 *   - 不打印 payload 中的 PII；
 *   - 由 server.js 启动时装载（见 start/stop）。
 */
'use strict';

const OrderCallback = require('../models/OrderCallback');
const StatusCallbackService = require('./StatusCallbackService');

const DEFAULT_INTERVAL_MS = 30 * 1000;
const DEFAULT_BATCH = 20;

function createWorker(options = {}) {
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
  const batch = Number(options.batch) > 0 ? Math.floor(Number(options.batch)) : DEFAULT_BATCH;
  const deliver = options.deliver || (id => StatusCallbackService.deliver(id));
  const findPending = options.findPending || (limit => OrderCallback.findPendingRetries(limit));
  const setIntervalFn = options.setIntervalFn || ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = options.clearIntervalFn || (timer => clearInterval(timer));

  let timer = null;
  let running = false;
  const stats = { scans: 0, delivered: 0, failed: 0, lastScanAt: null, lastError: null };

  async function scan() {
    if (running) return stats;
    running = true;
    stats.scans++;
    stats.lastScanAt = new Date().toISOString();
    try {
      const pending = await findPending(batch);
      for (const cb of pending) {
        try {
          const r = await deliver(cb.id);
          if (r && r.ok) stats.delivered++;
          else stats.failed++;
        } catch (e) {
          stats.failed++;
          stats.lastError = String(e && e.message || e);
          console.error('CallbackRetryWorker 单条投递异常:', stats.lastError);
        }
      }
    } catch (e) {
      stats.lastError = String(e && e.message || e);
      console.error('CallbackRetryWorker 扫描异常:', stats.lastError);
    } finally {
      running = false;
    }
    return { ...stats };
  }

  function start() {
    if (timer) return { started: false, reason: 'ALREADY_RUNNING' };
    timer = setIntervalFn(() => { scan().catch(() => {}); }, intervalMs);
    // 不阻塞进程退出
    if (timer && typeof timer.unref === 'function') timer.unref();
    return { started: true, intervalMs };
  }

  function stop() {
    if (!timer) return { stopped: false, reason: 'NOT_RUNNING' };
    clearIntervalFn(timer);
    timer = null;
    return { stopped: true };
  }

  return { scan, start, stop, stats: () => ({ ...stats }), isRunning: () => !!timer };
}

const defaultWorker = createWorker();

module.exports = {
  createWorker,
  scan: () => defaultWorker.scan(),
  start: () => defaultWorker.start(),
  stop: () => defaultWorker.stop(),
  stats: () => defaultWorker.stats(),
  DEFAULT_INTERVAL_MS,
};
