/**
 * test/callback-retry-worker.test.js
 * T3.3 回调重投扫描器：扫描、逐条投递、异常隔离、start/stop、投递幂等。
 * 运行：node --test test/callback-retry-worker.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const Worker = require('../backend/services/CallbackRetryWorker');

test('T3.3: scan 取待投回调并逐条投递', async () => {
  let delivered = [];
  const w = Worker.createWorker({
    findPending: async limit => [{ id: 1 }, { id: 2 }, { id: 3 }].slice(0, limit),
    deliver: async id => { delivered.push(id); return { ok: true }; },
  });
  const s = await w.scan();
  assert.deepEqual(delivered, [1, 2, 3]);
  assert.equal(s.delivered, 3);
  assert.equal(s.failed, 0);
});

test('T3.3: 单条异常不影响其余', async () => {
  let delivered = [];
  const w = Worker.createWorker({
    findPending: async () => [{ id: 1 }, { id: 2 }, { id: 3 }],
    deliver: async id => {
      if (id === 2) throw new Error('boom');
      delivered.push(id);
      return { ok: true };
    },
  });
  const s = await w.scan();
  assert.deepEqual(delivered, [1, 3]);
  assert.equal(s.delivered, 2);
  assert.equal(s.failed, 1);
  assert.equal(s.lastError, 'boom');
});

test('T3.3: batch 限制每批数量', async () => {
  let delivered = [];
  const w = Worker.createWorker({
    batch: 2,
    findPending: async limit => [{ id: 1 }, { id: 2 }, { id: 3 }].slice(0, limit),
    deliver: async id => { delivered.push(id); return { ok: true }; },
  });
  await w.scan();
  assert.equal(delivered.length, 2);
});

test('T3.3: start/stop 控制定时器（注入 fake timer）', async () => {
  let scheduled = null;
  const w = Worker.createWorker({
    intervalMs: 1000,
    setIntervalFn: (fn, ms) => { scheduled = { fn, ms }; return { unref() {} }; },
    clearIntervalFn: () => { scheduled = null; },
    findPending: async () => [],
    deliver: async () => ({ ok: true }),
  });
  const r1 = w.start();
  assert.equal(r1.started, true);
  assert.equal(scheduled.ms, 1000);
  assert.equal(w.isRunning(), true);
  const r2 = w.start();
  assert.equal(r2.started, false, '重复 start 应拒绝');
  const r3 = w.stop();
  assert.equal(r3.stopped, true);
  assert.equal(w.isRunning(), false);
});

test('T3.3: 连续 scan 不并发（running 锁）', async () => {
  let calls = 0;
  const w = Worker.createWorker({
    findPending: async () => {
      calls++;
      await new Promise(r => setTimeout(r, 20));
      return [];
    },
    deliver: async () => ({ ok: true }),
  });
  const p1 = w.scan();
  const p2 = w.scan(); // running 时应直接返回
  await Promise.all([p1, p2]);
  assert.equal(calls, 1, '第二次 scan 被 running 锁挡住');
});
