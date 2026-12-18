import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  createExpensiveOperationGate,
  describeBackpressureRejection,
  EXPENSIVE_OPERATION_REJECTION,
  ExpensiveOperationRejectedError,
  getExpensiveOperationGate,
  resetExpensiveOperationGates,
} from '../../src/lib/queue/expensiveOperationGate.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected the promise to reject');
}

describe('expensive operation gate (#1233) — normal path', () => {
  test('runs immediately while a slot is free and returns the task result', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 2 });
    assert.equal(await gate.run({ principal: 'u1', task: async () => 'done' }), 'done');
    const snap = gate.snapshot();
    assert.equal(snap.running, 0);
    assert.equal(snap.completed, 1);
    assert.equal(snap.admitted, 1);
  });

  test('queues FIFO once every slot is busy and drains as slots free up', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 5 });
    const first = deferred();
    const order = [];
    const a = gate.run({ principal: 'a', task: () => first.promise.then(() => order.push('a')) });
    const b = gate.run({ principal: 'b', task: async () => order.push('b') });
    const c = gate.run({ principal: 'c', task: async () => order.push('c') });
    assert.equal(gate.snapshot().running, 1);
    assert.equal(gate.snapshot().queued, 2);
    first.resolve();
    await Promise.all([a, b, c]);
    assert.deepEqual(order, ['a', 'b', 'c']);
    assert.equal(gate.snapshot().queued, 0);
    assert.equal(gate.snapshot().running, 0);
  });

  test('never runs more than maxConcurrent tasks at once', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 3, maxQueued: 20 });
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 12 }, (_, i) =>
      gate.run({
        principal: `user-${i}`,
        task: async () => {
          active += 1;
          peak = Math.max(peak, active);
          await tick();
          active -= 1;
        },
      }),
    );
    await Promise.all(tasks);
    assert.equal(peak, 3);
  });
});

describe('expensive operation gate (#1233) — backpressure / failure paths', () => {
  test('a full queue sheds load with a retryable 429 and a Retry-After hint', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 1 });
    const hold = deferred();
    const running = gate.run({ principal: 'a', task: () => hold.promise });
    const queued = gate.run({ principal: 'b', task: async () => 'b' });
    const error = await rejection(gate.run({ principal: 'c', task: async () => 'c' }));
    assert.ok(error instanceof ExpensiveOperationRejectedError);
    assert.equal(error.reason, EXPENSIVE_OPERATION_REJECTION.QUEUE_FULL);
    assert.equal(error.status, 429);
    assert.equal(error.retryable, true);
    assert.ok(error.retryAfterSeconds >= 1);
    hold.resolve();
    await Promise.all([running, queued]);
    assert.equal(gate.snapshot().rejected.QUEUE_FULL, 1);
  });

  test('a waiter that cannot get a slot in time is rejected with 503 and leaves the queue', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 2, queueTimeoutMs: 20 });
    const hold = deferred();
    const running = gate.run({ principal: 'a', task: () => hold.promise });
    let ran = false;
    const error = await rejection(gate.run({ principal: 'b', task: async () => { ran = true; } }));
    assert.equal(error.reason, EXPENSIVE_OPERATION_REJECTION.QUEUE_TIMEOUT);
    assert.equal(error.status, 503);
    assert.equal(gate.snapshot().queued, 0);
    hold.resolve();
    await running;
    await tick();
    assert.equal(ran, false, 'a timed-out waiter must never run later');
  });

  test('a failing task releases its slot so queued work still runs (recovery)', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 2 });
    const failing = gate.run({ principal: 'a', task: async () => { throw new Error('db exploded'); } });
    const next = gate.run({ principal: 'b', task: async () => 'recovered' });
    await assert.rejects(failing, /db exploded/);
    assert.equal(await next, 'recovered');
    const snap = gate.snapshot();
    assert.equal(snap.failed, 1);
    assert.equal(snap.running, 0);
  });

  test('a task that throws synchronously still releases its slot', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1 });
    await assert.rejects(gate.run({ principal: 'a', task: () => { throw new Error('sync'); } }), /sync/);
    assert.equal(await gate.run({ principal: 'a', task: async () => 'ok' }), 'ok');
  });

  test('an aborted request leaves the queue without running', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 2 });
    const hold = deferred();
    const running = gate.run({ principal: 'a', task: () => hold.promise });
    const controller = new AbortController();
    let ran = false;
    const waiting = gate.run({ principal: 'b', signal: controller.signal, task: async () => { ran = true; } });
    controller.abort();
    const error = await rejection(waiting);
    assert.equal(error.reason, EXPENSIVE_OPERATION_REJECTION.ABORTED);
    assert.equal(error.retryable, false);
    assert.equal(error.retryAfterSeconds, null);
    hold.resolve();
    await running;
    await tick();
    assert.equal(ran, false);
    assert.equal(gate.snapshot().queued, 0);
  });

  test('an already-aborted signal is rejected before taking a slot', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export' });
    const controller = new AbortController();
    controller.abort();
    const error = await rejection(gate.run({ principal: 'a', signal: controller.signal, task: async () => 1 }));
    assert.equal(error.reason, EXPENSIVE_OPERATION_REJECTION.ABORTED);
    assert.equal(gate.snapshot().admitted, 0);
  });

  test('close() rejects waiters, refuses new work and lets running tasks finish', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 2 });
    const hold = deferred();
    const running = gate.run({ principal: 'a', task: () => hold.promise.then(() => 'finished') });
    const waiting = gate.run({ principal: 'b', task: async () => 'never' });
    gate.close();
    assert.equal((await rejection(waiting)).reason, EXPENSIVE_OPERATION_REJECTION.CLOSED);
    assert.equal((await rejection(gate.run({ principal: 'c', task: async () => 1 }))).reason, 'CLOSED');
    hold.resolve();
    assert.equal(await running, 'finished');
  });
});

describe('expensive operation gate (#1233) — retry path', () => {
  test('a shed caller that retries after capacity frees up succeeds', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 0 });
    const hold = deferred();
    const running = gate.run({ principal: 'a', task: () => hold.promise });
    const first = await rejection(gate.run({ principal: 'b', task: async () => 'b' }));
    assert.equal(first.reason, 'QUEUE_FULL');
    hold.resolve();
    await running;
    assert.equal(await gate.run({ principal: 'b', task: async () => 'b' }), 'b');
  });

  test('Retry-After grows with the backlog and observed duration, within bounds', async () => {
    let clock = 0;
    const gate = createExpensiveOperationGate({
      operation: 'export',
      maxConcurrent: 1,
      maxQueued: 10,
      defaultDurationMs: 1_000,
      maxRetryAfterSeconds: 30,
      now: () => clock,
    });
    // Teach the gate that a task takes ~10s.
    for (let i = 0; i < 20; i += 1) {
      await gate.run({ principal: 'warm', task: async () => { clock += 10_000; } });
    }
    const hold = deferred();
    const running = gate.run({ principal: 'a', task: () => hold.promise });
    const waiters = ['b', 'c', 'd'].map((p) => gate.run({ principal: p, task: async () => p }));
    // Fill the queue to force a rejection and read its hint.
    const extra = Array.from({ length: 7 }, (_, i) => gate.run({ principal: `q${i}`, task: async () => i }));
    const error = await rejection(gate.run({ principal: 'late', task: async () => 0 }));
    assert.equal(error.retryAfterSeconds, 30, 'capped at maxRetryAfterSeconds');
    hold.resolve();
    await Promise.all([running, ...waiters, ...extra]);
  });

  test('describeBackpressureRejection maps rejections to an HTTP response without internals', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 0 });
    const hold = deferred();
    const running = gate.run({ principal: 'a', task: () => hold.promise });
    const error = await rejection(gate.run({ principal: 'b', task: async () => 0 }));
    const response = describeBackpressureRejection(error);
    assert.equal(response.status, 429);
    assert.equal(response.headers['Retry-After'], String(error.retryAfterSeconds));
    assert.equal(response.headers['Cache-Control'], 'no-store');
    assert.equal(response.body.error.code, 'EXPENSIVE_OPERATION_QUEUE_FULL');
    assert.equal(response.body.error.retryable, true);
    const serialized = JSON.stringify(response.body);
    assert.ok(!/maxConcurrent|maxQueued|running|queued/.test(serialized), 'no capacity internals leak');
    assert.equal(describeBackpressureRejection(new Error('other')), null);
    hold.resolve();
    await running;
  });
});

describe('expensive operation gate (#1233) — authorization path', () => {
  test('an anonymous caller is refused and never consumes capacity', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1 });
    for (const principal of [undefined, null, '', '   ']) {
      let ran = false;
      const error = await rejection(gate.run({ principal, task: async () => { ran = true; } }));
      assert.equal(error.reason, EXPENSIVE_OPERATION_REJECTION.UNAUTHENTICATED);
      assert.equal(error.status, 401);
      assert.equal(ran, false);
    }
    assert.equal(gate.snapshot().admitted, 0);
  });

  test('one principal cannot hold more than maxPerPrincipal slots + waiters', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 2, maxQueued: 10, maxPerPrincipal: 1 });
    const hold = deferred();
    const first = gate.run({ principal: 'greedy', task: () => hold.promise });
    const error = await rejection(gate.run({ principal: 'greedy', task: async () => 0 }));
    assert.equal(error.reason, EXPENSIVE_OPERATION_REJECTION.PRINCIPAL_LIMIT);
    assert.equal(error.status, 429);
    // Other callers are unaffected.
    assert.equal(await gate.run({ principal: 'other', task: async () => 'ok' }), 'ok');
    hold.resolve();
    await first;
    // The slot is returned when the task settles.
    assert.equal(await gate.run({ principal: 'greedy', task: async () => 'again' }), 'again');
  });

  test('a queued caller can start again as soon as its previous run settles', async () => {
    const gate = createExpensiveOperationGate({ operation: 'export', maxConcurrent: 1, maxQueued: 2, maxPerPrincipal: 1 });
    const hold = deferred();
    const first = gate.run({ principal: 'a', task: () => hold.promise });
    const queued = gate.run({ principal: 'b', task: async () => 'b1' });
    hold.resolve();
    await first;
    assert.equal(await queued, 'b1');
    assert.equal(gate.snapshot().running, 0);
    assert.equal(await gate.run({ principal: 'b', task: async () => 'b2' }), 'b2');
  });

  test('rejects invalid configuration', () => {
    assert.throws(() => createExpensiveOperationGate({}), /operation/);
    assert.throws(() => createExpensiveOperationGate({ operation: 'x', maxConcurrent: 0 }), /maxConcurrent/);
    assert.throws(() => createExpensiveOperationGate({ operation: 'x', maxQueued: -1 }), /maxQueued/);
    assert.throws(() => createExpensiveOperationGate({ operation: 'x', queueTimeoutMs: 1.5 }), /queueTimeoutMs/);
  });

  test('shared gates are reused per operation and can be reset', () => {
    resetExpensiveOperationGates();
    const a = getExpensiveOperationGate('shared-op', { maxConcurrent: 1 });
    const b = getExpensiveOperationGate('shared-op', { maxConcurrent: 9 });
    assert.equal(a, b);
    assert.equal(b.snapshot().maxConcurrent, 1);
    resetExpensiveOperationGates();
    assert.notEqual(getExpensiveOperationGate('shared-op'), a);
    resetExpensiveOperationGates();
  });
});
