/**
 * Bounded queue backpressure for expensive request-path operations (#1233).
 *
 * `boundedBackpressure.js` (#984) decides whether a *background job* may be
 * enqueued, and `boundedConcurrencyRunner.js` (#1118) caps in-process worker
 * jobs. Neither protects the HTTP request path: a burst of export requests
 * (learner data export, support evidence export) runs every expensive query
 * and serialization at once, exhausting memory and the Mongo pool for every
 * other route.
 *
 * A gate holds a fixed number of execution slots and a bounded FIFO wait queue
 * per operation:
 *
 *   - Fast path: a free slot runs the task immediately.
 *   - Queue: when all slots are busy the caller waits, up to `maxQueued`
 *     waiters, for at most `queueTimeoutMs`.
 *   - Shed: a full queue rejects with QUEUE_FULL (HTTP 429); a waiter that
 *     times out rejects with QUEUE_TIMEOUT (HTTP 503). Both carry a
 *     Retry-After estimate derived from observed task durations.
 *   - Fairness: one principal may hold at most `maxPerPrincipal` slots plus
 *     waiters, so a single caller cannot fill the queue for everyone.
 *   - Authorization: the gate never admits an anonymous caller. Routes must
 *     authenticate and authorize *before* entering the gate, so rejected
 *     callers never consume capacity.
 *   - Cancellation: an aborted request (client disconnect) leaves the queue
 *     without ever running.
 *   - Recovery: a slot is released exactly once when the task settles,
 *     whether it resolved or threw, so failures cannot leak capacity.
 *
 * The gate is in-process state. It bounds each server instance; it is not a
 * cluster-wide limit. See docs/expensive-operation-backpressure.md.
 */

export const EXPENSIVE_OPERATION_REJECTION = Object.freeze({
  QUEUE_FULL: 'QUEUE_FULL',
  QUEUE_TIMEOUT: 'QUEUE_TIMEOUT',
  PRINCIPAL_LIMIT: 'PRINCIPAL_LIMIT',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  ABORTED: 'ABORTED',
  CLOSED: 'CLOSED',
});

const REJECTION_STATUS = Object.freeze({
  QUEUE_FULL: 429,
  QUEUE_TIMEOUT: 503,
  PRINCIPAL_LIMIT: 429,
  UNAUTHENTICATED: 401,
  ABORTED: 499,
  CLOSED: 503,
});

const RETRYABLE = new Set(['QUEUE_FULL', 'QUEUE_TIMEOUT', 'PRINCIPAL_LIMIT', 'CLOSED']);

export class ExpensiveOperationRejectedError extends Error {
  constructor(reason, { operation, retryAfterSeconds = null } = {}) {
    super(`Expensive operation "${operation}" rejected: ${reason}`);
    this.name = 'ExpensiveOperationRejectedError';
    this.reason = reason;
    this.operation = operation;
    this.status = REJECTION_STATUS[reason] ?? 503;
    this.code = `EXPENSIVE_OPERATION_${reason}`;
    this.retryable = RETRYABLE.has(reason);
    this.retryAfterSeconds = this.retryable ? retryAfterSeconds : null;
  }
}

function positiveInteger(value, name, { allowZero = false } = {}) {
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(value) || value < min) {
    throw new TypeError(`${name} must be an integer >= ${min}`);
  }
  return value;
}

/**
 * @param {object} options
 * @param {string} options.operation         Stable name used in errors and metrics.
 * @param {number} [options.maxConcurrent=2] Slots that may execute at once.
 * @param {number} [options.maxQueued=10]    Waiters allowed while every slot is busy.
 * @param {number} [options.maxPerPrincipal=1] Slots + waiters one principal may hold.
 * @param {number} [options.queueTimeoutMs=10000] Longest a waiter may wait for a slot.
 * @param {number} [options.minRetryAfterSeconds=1]
 * @param {number} [options.maxRetryAfterSeconds=120]
 * @param {number} [options.defaultDurationMs=2000] Duration estimate before any task completes.
 * @param {() => number} [options.now]
 */
export function createExpensiveOperationGate({
  operation,
  maxConcurrent = 2,
  maxQueued = 10,
  maxPerPrincipal = 1,
  queueTimeoutMs = 10_000,
  minRetryAfterSeconds = 1,
  maxRetryAfterSeconds = 120,
  defaultDurationMs = 2_000,
  now = () => Date.now(),
} = {}) {
  if (typeof operation !== 'string' || !operation.trim()) {
    throw new TypeError('operation must be a non-empty string');
  }
  positiveInteger(maxConcurrent, 'maxConcurrent');
  positiveInteger(maxQueued, 'maxQueued', { allowZero: true });
  positiveInteger(maxPerPrincipal, 'maxPerPrincipal');
  positiveInteger(queueTimeoutMs, 'queueTimeoutMs');

  const waiters = [];
  const holdings = new Map(); // principal -> running + queued count
  let running = 0;
  let closed = false;
  let averageDurationMs = defaultDurationMs;
  const stats = {
    admitted: 0,
    queued: 0,
    completed: 0,
    failed: 0,
    rejected: { QUEUE_FULL: 0, QUEUE_TIMEOUT: 0, PRINCIPAL_LIMIT: 0, UNAUTHENTICATED: 0, ABORTED: 0, CLOSED: 0 },
  };

  function retryAfterSeconds() {
    // Expected wait for the whole queue to drain through the available slots.
    const backlog = waiters.length + 1;
    const estimate = Math.ceil((averageDurationMs * backlog) / maxConcurrent / 1000);
    return Math.min(maxRetryAfterSeconds, Math.max(minRetryAfterSeconds, estimate));
  }

  function reject(reason) {
    stats.rejected[reason] += 1;
    return new ExpensiveOperationRejectedError(reason, { operation, retryAfterSeconds: retryAfterSeconds() });
  }

  function hold(principal) {
    holdings.set(principal, (holdings.get(principal) || 0) + 1);
  }

  function unhold(principal) {
    const next = (holdings.get(principal) || 0) - 1;
    if (next > 0) holdings.set(principal, next);
    else holdings.delete(principal);
  }

  function recordDuration(ms) {
    // Exponential moving average keeps Retry-After responsive without storing samples.
    averageDurationMs = Math.max(1, Math.round(averageDurationMs * 0.8 + ms * 0.2));
  }

  async function execute(principal, task) {
    running += 1;
    stats.admitted += 1;
    const startedAt = now();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      running -= 1;
      unhold(principal);
      recordDuration(now() - startedAt);
      pump();
    };
    try {
      const result = await task();
      stats.completed += 1;
      return result;
    } catch (error) {
      stats.failed += 1;
      throw error;
    } finally {
      release();
    }
  }

  function removeWaiter(waiter) {
    const index = waiters.indexOf(waiter);
    if (index === -1) return false;
    waiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.detach();
    unhold(waiter.principal);
    return true;
  }

  function pump() {
    while (running < maxConcurrent && waiters.length > 0) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timer);
      waiter.detach();
      // The waiter's holding transfers to the running slot.
      running += 1;
      stats.admitted += 1;
      const startedAt = now();
      // Release the slot before settling so a caller that retries as soon as
      // its promise settles is not refused by its own holding.
      const release = () => {
        running -= 1;
        unhold(waiter.principal);
        recordDuration(now() - startedAt);
      };
      Promise.resolve()
        .then(waiter.task)
        .then(
          (result) => {
            stats.completed += 1;
            release();
            waiter.resolve(result);
          },
          (error) => {
            stats.failed += 1;
            release();
            waiter.reject(error);
          },
        )
        .finally(pump);
    }
  }

  return {
    operation,

    /**
     * Run `task` once a slot is free.
     *
     * @param {object} params
     * @param {string} params.principal   Authenticated caller id. Required.
     * @param {() => Promise<any>} params.task
     * @param {AbortSignal} [params.signal] Abort to leave the queue (e.g. request.signal).
     */
    run({ principal, task, signal } = {}) {
      if (typeof task !== 'function') throw new TypeError('task must be a function');
      if (closed) return Promise.reject(reject(EXPENSIVE_OPERATION_REJECTION.CLOSED));
      const caller = typeof principal === 'string' ? principal.trim() : '';
      if (!caller) return Promise.reject(reject(EXPENSIVE_OPERATION_REJECTION.UNAUTHENTICATED));
      if (signal?.aborted) return Promise.reject(reject(EXPENSIVE_OPERATION_REJECTION.ABORTED));
      if ((holdings.get(caller) || 0) >= maxPerPrincipal) {
        return Promise.reject(reject(EXPENSIVE_OPERATION_REJECTION.PRINCIPAL_LIMIT));
      }

      if (running < maxConcurrent && waiters.length === 0) {
        hold(caller);
        return execute(caller, task);
      }

      if (waiters.length >= maxQueued) {
        return Promise.reject(reject(EXPENSIVE_OPERATION_REJECTION.QUEUE_FULL));
      }

      hold(caller);
      stats.queued += 1;
      return new Promise((resolve, rejectWaiter) => {
        const waiter = { principal: caller, task, resolve, reject: rejectWaiter, timer: null, detach: () => {} };
        waiter.timer = setTimeout(() => {
          if (removeWaiter(waiter)) rejectWaiter(reject(EXPENSIVE_OPERATION_REJECTION.QUEUE_TIMEOUT));
        }, queueTimeoutMs);
        if (signal && typeof signal.addEventListener === 'function') {
          const onAbort = () => {
            if (removeWaiter(waiter)) rejectWaiter(reject(EXPENSIVE_OPERATION_REJECTION.ABORTED));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          waiter.detach = () => signal.removeEventListener('abort', onAbort);
        }
        waiters.push(waiter);
      });
    },

    /** Stop admitting work and reject every waiter. Running tasks finish normally. */
    close() {
      closed = true;
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.detach();
        unhold(waiter.principal);
        waiter.reject(reject(EXPENSIVE_OPERATION_REJECTION.CLOSED));
      }
    },

    snapshot() {
      return {
        operation,
        running,
        queued: waiters.length,
        maxConcurrent,
        maxQueued,
        maxPerPrincipal,
        averageDurationMs,
        closed,
        admitted: stats.admitted,
        queuedTotal: stats.queued,
        completed: stats.completed,
        failed: stats.failed,
        rejected: { ...stats.rejected },
      };
    },
  };
}

/**
 * Map a gate rejection to an HTTP response description. Returns null for any
 * other error so the caller's own error handling stays in charge.
 *
 * The body deliberately omits queue depth and capacity: clients only learn
 * that they should retry and when.
 */
export function describeBackpressureRejection(error) {
  if (!(error instanceof ExpensiveOperationRejectedError)) return null;
  const headers = { 'Cache-Control': 'no-store' };
  if (error.retryAfterSeconds != null) headers['Retry-After'] = String(error.retryAfterSeconds);
  return {
    status: error.status,
    headers,
    body: {
      error: {
        code: error.code,
        message: error.retryable
          ? 'This operation is busy right now. Please retry shortly.'
          : 'This operation could not be started.',
        retryable: error.retryable,
        retryAfterSeconds: error.retryAfterSeconds,
        supportAction: error.retryable ? 'retry_later' : null,
      },
    },
  };
}

const gates = new Map();

/**
 * Process-wide gate per operation name. The first caller's options win; later
 * callers get the same instance so every request shares one budget.
 */
export function getExpensiveOperationGate(operation, options = {}) {
  if (!gates.has(operation)) gates.set(operation, createExpensiveOperationGate({ ...options, operation }));
  return gates.get(operation);
}

/** Test helper: drop every shared gate. */
export function resetExpensiveOperationGates() {
  for (const gate of gates.values()) gate.close();
  gates.clear();
}
