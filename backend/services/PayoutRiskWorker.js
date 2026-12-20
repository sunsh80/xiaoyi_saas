// backend/services/PayoutRiskWorker.js
/**
 * T5.2 风控扫描调度器（定时）
 *
 * 第一性原理：敞口是随时间累积的，只在管理员点按钮时才检查 = 违约方可以在
 * 两次人工检查之间无限派单。调度层只负责"定时触发扫描"，冻结规则全在
 * PayoutRiskService.scanAndSuspend，解封永远不自动化（管理员显式调用）。
 *
 * 借鉴 CallbackRetryWorker 的工厂模式（scheduler 可注入，单测不依赖真实定时器）。
 * 纪律：running 锁防并发、单轮异常不影响后续、不打印 PII、server.js 启动时装载。
 */
'use strict';

const PayoutRiskService = require('./PayoutRiskService');

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

function createWorker(options = {}) {
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
  const scanFn = options.scanFn || (() => PayoutRiskService.scanAndSuspend());
  const setIntervalFn = options.setIntervalFn || ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = options.clearIntervalFn || (timer => clearInterval(timer));

  let timer = null;
  let running = false;
  const stats = { scans: 0, suspended: 0, lastScanAt: null, lastError: null };

  async function scan() {
    if (running) return stats;
    running = true;
    stats.scans++;
    stats.lastScanAt = new Date().toISOString();
    try {
      const result = await scanFn();
      if (result && Array.isArray(result.suspended)) stats.suspended += result.suspended.length;
      else if (result && result.ok === false) stats.lastError = result.code || 'SCAN_FAILED';
    } catch (e) {
      stats.lastError = String(e && e.message || e);
      console.error('PayoutRiskWorker 扫描异常:', stats.lastError);
    } finally {
      running = false;
    }
    return { ...stats };
  }

  function start() {
    if (timer) return { started: false, reason: 'ALREADY_RUNNING' };
    timer = setIntervalFn(() => { scan().catch(() => {}); }, intervalMs);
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
