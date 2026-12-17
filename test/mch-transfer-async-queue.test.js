// test/mch-transfer-async-queue.test.js
/**
 * X3b 异步发放队列单测（不连 DB / 不连微信 / 不碰钱）
 * 通过 createQueue 注入可控 issuer 与 scheduler，验证调度语义而非资金结果。
 */
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

const {
  createQueue,
  QUEUE_TASK_TIMEOUT,
  QUEUE_TASK_EXCEPTION,
  QUEUE_FULL,
} = require('../backend/services/PayoutDispatchQueue');

function params(pointKey) {
  return { bizType: 'loading_fee', bizRef: '990078', pointKey };
}

/** scheduler 只收集不执行，由测试显式 await drain，保证时序可控 */
function harness(options = {}) {
  const scheduled = [];
  const q = createQueue({
    scheduler: fn => scheduled.push(fn),
    ...options,
  });
  return { q, scheduled };
}

test('enqueue 立即返回入队回执，不 await 发放', async () => {
  let issuerCalls = 0;
  const { q } = harness({
    issuer: async () => {
      issuerCalls++;
      return { ok: true, dry_run: true };
    },
  });
  const r = q.enqueue(params('P1'));
  assert.strictEqual(r.queued, true);
  assert.strictEqual('ok' in r, false, '入队回执不得含 ok，避免被误读为发放结果');
  assert.strictEqual(r.duplicate, false);
  assert.match(r.request_no, /^AUTO-XYPAY[0-9A-F]{16}$/);
  assert.strictEqual(issuerCalls, 0, 'enqueue 不得触发发放');
  assert.strictEqual(q.stats().size, 1);
  const s = await q.drain();
  assert.strictEqual(issuerCalls, 1);
  assert.strictEqual(s.size, 0);
  assert.strictEqual(s.running, false);
  assert.strictEqual(s.in_flight, 0);
  assert.strictEqual(s.last_result.ok, true);
});

test('同一 request_no 去重：重复 identity 不重复入队', async () => {
  let issuerCalls = 0;
  const { q } = harness({
    issuer: async () => {
      issuerCalls++;
      return { ok: true, duplicate: false };
    },
  });
  const r1 = q.enqueue(params('P1'));
  const r2 = q.enqueue(params('P1'));
  assert.strictEqual(r1.duplicate, false);
  assert.strictEqual(r2.duplicate, true);
  assert.strictEqual(q.stats().size, 1);
  await q.drain();
  assert.strictEqual(issuerCalls, 1, '不得重复出钱');
  assert.strictEqual(q.stats().duplicates, 1);
  // 消费完成后再次入队：允许回放，由 issueByObligation 的幂等决定结果
  const r3 = q.enqueue(params('P1'));
  assert.strictEqual(r3.duplicate, false);
  await q.drain();
  assert.strictEqual(issuerCalls, 2);
});

test('串行 FIFO：并发数恒为 1，顺序与入队一致', async () => {
  let active = 0;
  let maxActive = 0;
  const seen = [];
  const { q } = harness({
    issuer: async p => {
      active++;
      maxActive = Math.max(maxActive, active);
      seen.push(p.pointKey);
      await new Promise(r => setTimeout(r, 5));
      active--;
      return { ok: true };
    },
  });
  for (const k of ['A', 'B', 'C', 'D']) q.enqueue(params(k));
  await q.drain();
  assert.deepStrictEqual(seen, ['A', 'B', 'C', 'D']);
  assert.strictEqual(maxActive, 1);
});

test('每任务超时：释放槽位、不重试不换号，后续任务仍执行', async () => {
  const seen = [];
  const { q } = harness({
    taskTimeoutMs: 10,
    issuer: async p => {
      seen.push(p.pointKey);
      if (p.pointKey === 'SLOW') return new Promise(() => {}); // 永不 resolve
      return { ok: true };
    },
  });
  q.enqueue(params('SLOW'));
  q.enqueue(params('FAST'));
  const s = await q.drain();
  assert.deepStrictEqual(seen, ['SLOW', 'FAST'], '超时不得饿死后续任务');
  assert.strictEqual(s.timeouts, 1);
  assert.strictEqual(s.failed, 1);
  assert.strictEqual(s.drained, 2);
  // 日志/统计不落 PII
  assert.ok(!JSON.stringify(s).includes('openid'));
});

test('issuer 抛异常不冲垮队列，返回可判定 code', async () => {
  const { q } = harness({
    issuer: async () => {
      throw new Error('stub boom');
    },
  });
  q.enqueue(params('P1'));
  const s = await q.drain();
  assert.strictEqual(s.failed, 1);
  assert.strictEqual(s.last_result.code, QUEUE_TASK_EXCEPTION);
  assert.strictEqual(s.size, 0);
  assert.strictEqual(s.in_flight, 0);
});

test('队列上限：满载拒绝并给可判定 code', async () => {
  const { q } = harness({ maxSize: 1, issuer: async () => ({ ok: true }) });
  assert.strictEqual(q.enqueue(params('P1')).queued, true);
  const r = q.enqueue(params('P2'));
  assert.strictEqual(r.queued, false);
  assert.strictEqual(r.code, QUEUE_FULL);
  assert.strictEqual(q.stats().size, 1);
  await q.drain();
  assert.strictEqual(q.stats().rejected, 1);
});

test('非法入参 fail-closed，不入队不调度', async () => {
  const { q, scheduled } = harness({ issuer: async () => ({ ok: true }) });
  const r1 = q.enqueue({ bizType: 'loading_fee', pointKey: 'P1' });
  const r2 = q.enqueue(null);
  assert.strictEqual(r1.code, 'INVALID_PARAMS');
  assert.strictEqual(r2.code, 'INVALID_PARAMS');
  assert.strictEqual(scheduled.length, 0);
  assert.strictEqual(q.stats().size, 0);
});

test('并发 drain 调用不重复消费', async () => {
  let issuerCalls = 0;
  const { q } = harness({
    issuer: async () => {
      issuerCalls++;
      await new Promise(r => setTimeout(r, 5));
      return { ok: true };
    },
  });
  q.enqueue(params('P1'));
  const [a, b] = await Promise.all([q.drain(), q.drain()]);
  assert.strictEqual(issuerCalls, 1);
  assert.strictEqual(a.size, 0);
  assert.strictEqual(b.size, 0);
});

test('默认单例导出接口齐备（不触发真实发放）', () => {
  const Q = require('../backend/services/PayoutDispatchQueue');
  for (const k of ['createQueue', 'enqueue', 'drain', 'stats', 'DEFAULT_TASK_TIMEOUT_MS', 'QUEUE_TASK_TIMEOUT']) {
    assert.ok(k in Q, `missing ${k}`);
  }
  assert.strictEqual(Q.QUEUE_TASK_TIMEOUT, QUEUE_TASK_TIMEOUT);
  const s = Q.stats();
  assert.strictEqual(typeof s.size, 'number');
  assert.strictEqual(typeof s.task_timeout_ms, 'number');
});
