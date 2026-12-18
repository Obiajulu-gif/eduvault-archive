/**
 * Automated Verification: Correlation IDs across API and Workers (Issue #1240)
 *
 * Covers Acceptance Criteria:
 *   1. Normal Path: Inbound API header -> ALS context -> background job enqueue -> worker execution -> child W3C traceparent & Stellar outbound headers.
 *   2. Failure Path: Handler exceptions stamp x-correlation-id without leaking internals; worker failures & dead-letters preserve correlationId in error/attempt logs; invalid/unsafe headers fall back to fresh UUID.
 *   3. Retry Path: Automatic backoff retries & operator dead-letter retries preserve the originating correlationId while tracking attempt count & retryCorrelationId.
 *   4. Authorization Path: Unauthorized actors cannot inspect/filter/retry correlation traces; 401/403 API responses preserve x-correlation-id; resource owners can read own trace.
 */

import assert from 'node:assert/strict';
import { describe, test, beforeEach } from 'node:test';

import {
  CORRELATION_HEADER,
  TRACEPARENT_HEADER,
  CLIENT_NAME_HEADER,
  CLIENT_VERSION_HEADER,
  ATTEMPT_HEADER,
  CorrelationAuthorizationError,
  assertCorrelationAuthorized,
  extractCorrelationId,
  extractTraceparent,
  generateTraceparent,
  getCurrentCorrelationId,
  getCurrentTraceContext,
  runWithCorrelationId,
  runWorkerWithCorrelation,
  buildStellarRequestHeaders,
  createCorrelatedFetch,
  withCorrelation,
  retryWithCorrelation,
} from '../../src/lib/api/correlationPropagation.js';

import {
  BACKGROUND_JOBS_COLLECTION,
  registerJobHandler,
  clearJobHandlers,
  enqueueJob,
  processNextJob,
  inspectJob,
  listJobs,
  retryJob,
  reprocessDeadLetters,
} from '../../src/lib/workers/backgroundWorker.js';

function createMockDb() {
  const store = new Map();

  function matchesFilter(doc, filter) {
    for (const [key, cond] of Object.entries(filter)) {
      if (key === '$or') {
        if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
        continue;
      }
      const val = doc[key];
      if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
        if ('$lte' in cond && !(val instanceof Date && val.getTime() <= cond.$lte.getTime())) return false;
        if ('$in' in cond && !cond.$in.includes(val)) return false;
        continue;
      }
      if (val !== cond) return false;
    }
    return true;
  }

  function applyUpdate(doc, update) {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        doc[k] = (doc[k] || 0) + v;
      }
    }
    if (update.$push) {
      for (const [k, v] of Object.entries(update.$push)) {
        if (!Array.isArray(doc[k])) doc[k] = [];
        doc[k].push(v);
      }
    }
  }

  return {
    collection(name) {
      if (!store.has(name)) store.set(name, []);
      const docs = store.get(name);
      return {
        async insertOne(doc) {
          docs.push(structuredClone(doc));
          return { acknowledged: true, insertedId: doc.jobId };
        },
        async findOne(filter) {
          const found = docs.find((d) => matchesFilter(d, filter));
          return found ? structuredClone(found) : null;
        },
        async findOneAndUpdate(filter, update, options = {}) {
          let candidates = docs.filter((d) => matchesFilter(d, filter));
          if (options.sort?.scheduledFor === 1) {
            candidates.sort((a, b) => a.scheduledFor - b.scheduledFor);
          }
          const target = candidates[0];
          if (!target) return null;
          applyUpdate(target, update);
          return { value: structuredClone(target) };
        },
        async updateOne(filter, update) {
          const target = docs.find((d) => matchesFilter(d, filter));
          if (target) applyUpdate(target, update);
          return { modifiedCount: target ? 1 : 0 };
        },
        find(filter) {
          let results = docs.filter((d) => matchesFilter(d, filter)).map((d) => structuredClone(d));
          return {
            sort() { return this; },
            skip(n) { results = results.slice(n); return this; },
            limit(n) { results = results.slice(0, n); return this; },
            async toArray() { return results; },
          };
        },
        async countDocuments(filter) {
          return docs.filter((d) => matchesFilter(d, filter)).length;
        },
      };
    },
  };
}

describe('Correlation IDs across API and Workers (Issue #1240)', () => {
  let db;

  beforeEach(() => {
    db = createMockDb();
    clearJobHandlers();
  });

  describe('Normal Path — End-to-End API -> Worker -> Downstream Stellar Propagation', () => {
    test('propagates inbound x-correlation-id and W3C traceparent from API handler into queued worker and downstream fetch', async () => {
      const inboundTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const inboundParentSpan = '00f067aa0ba902b7';
      const inboundTraceparent = `00-${inboundTraceId}-${inboundParentSpan}-01`;
      const inboundCid = 'req-stellar-checkout-001';

      let workerObservedCid = null;
      let workerObservedTraceparent = null;
      let outboundFetchHeaders = null;
      let stellarHeaders = null;

      registerJobHandler('stellar:verify-receipt', async (payload, context) => {
        workerObservedCid = getCurrentCorrelationId();
        workerObservedTraceparent = context.traceparent;

        const cfetch = createCorrelatedFetch(async (_url, init) => {
          outboundFetchHeaders = init.headers;
          return { ok: true };
        });
        await cfetch('https://soroban-testnet.stellar.org');

        stellarHeaders = buildStellarRequestHeaders({ attempt: context.attemptCount });
        return { verified: true, txHash: payload.txHash };
      });

      const apiHandler = withCorrelation(async (_req, correlationId) => {
        const job = await enqueueJob({
          name: 'stellar:verify-receipt',
          payload: { txHash: 'abc123' },
          db,
        });
        return new Response(JSON.stringify({ jobId: job.jobId, correlationId }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const req = new Request('https://eduvault.app/api/purchase', {
        headers: {
          [CORRELATION_HEADER]: inboundCid,
          [TRACEPARENT_HEADER]: inboundTraceparent,
        },
      });

      const res = await apiHandler(req);
      assert.equal(res.status, 202);
      assert.equal(res.headers.get(CORRELATION_HEADER), inboundCid);
      assert.equal(res.headers.get(TRACEPARENT_HEADER), inboundTraceparent);

      const { jobId } = await res.json();
      const queuedJob = await inspectJob(jobId, { db });
      assert.equal(queuedJob.correlationId, inboundCid);
      assert.equal(queuedJob.traceparent, inboundTraceparent);

      // Process job outside the API request async frame
      assert.equal(getCurrentCorrelationId(), null);
      const outcome = await processNextJob({ workerId: 'worker-alpha', db });

      assert.equal(outcome.processed, true);
      assert.equal(outcome.success, true);
      assert.equal(outcome.correlationId, inboundCid);
      assert.equal(workerObservedCid, inboundCid);

      // Worker span shares trace-id with API but mints a fresh child span-id
      const [, workerTraceId, workerSpanId] = workerObservedTraceparent.split('-');
      assert.equal(workerTraceId, inboundTraceId);
      assert.notEqual(workerSpanId, inboundParentSpan);

      // Downstream fetch & Stellar RPC/Horizon headers carry correlation & client metadata
      assert.equal(outboundFetchHeaders[CORRELATION_HEADER], inboundCid);
      assert.equal(outboundFetchHeaders[TRACEPARENT_HEADER], workerObservedTraceparent);
      assert.equal(stellarHeaders[CORRELATION_HEADER], inboundCid);
      assert.equal(stellarHeaders[CLIENT_NAME_HEADER], 'eduvault');
      assert.equal(stellarHeaders[CLIENT_VERSION_HEADER], '0.1.0');
      assert.equal(stellarHeaders[ATTEMPT_HEADER], '1');

      // Completion attempt log carries correlationId
      const completed = await inspectJob(jobId, { db });
      assert.equal(completed.attempts[0].correlationId, inboundCid);
    });

    test('cron/system worker generates fallback correlationId when job has no inbound context', async () => {
      let observed = null;
      await runWorkerWithCorrelation({}, async (ctx) => {
        observed = { ctx, ambient: getCurrentCorrelationId(), full: getCurrentTraceContext() };
      });
      assert.match(observed.ambient, /^[0-9a-f-]{36}$/);
      assert.equal(observed.ctx.correlationId, observed.ambient);
      assert.ok(extractTraceparent({ [TRACEPARENT_HEADER]: observed.ctx.traceparent }));
    });
  });

  describe('Failure Path — Malformed Headers, Handler Crashes & Dead-Letter Tracing', () => {
    test('rejects invalid W3C traceparent (all-zero trace/span IDs or version ff) and unsafe correlation IDs', () => {
      assert.equal(extractTraceparent({ traceparent: '00-00000000000000000000000000000000-00f067aa0ba902b7-01' }), null);
      assert.equal(extractTraceparent({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01' }), null);
      assert.equal(extractTraceparent({ traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }), null);

      const safeFallback = extractCorrelationId({ [CORRELATION_HEADER]: 'bad\r\nInjected: header' });
      assert.match(safeFallback, /^[0-9a-f-]{36}$/);
      assert.ok(generateTraceparent().startsWith('00-'));
    });

    test('preserves correlationId on thrown API errors and failed/dead-lettered worker jobs', async () => {
      const failingApi = withCorrelation(async () => {
        const err = new Error('Downstream Horizon timeout');
        err.status = 504;
        err.code = 'HORIZON_TIMEOUT';
        throw err;
      });

      const res = await failingApi(
        new Request('https://eduvault.app/api/checkout', {
          headers: { [CORRELATION_HEADER]: 'fail-trace-504' },
        })
      );
      assert.equal(res.status, 504);
      assert.equal(res.headers.get(CORRELATION_HEADER), 'fail-trace-504');
      const body = await res.json();
      assert.equal(body.correlationId, 'fail-trace-504');
      assert.equal(body.error.code, 'HORIZON_TIMEOUT');

      // Worker failure & dead-letter
      registerJobHandler('ipfs:pin', async () => {
        throw new Error('Pinata 503');
      });

      const job = await enqueueJob({
        name: 'ipfs:pin',
        maxAttempts: 1,
        correlationId: 'fail-worker-cid',
        db,
      });

      const outcome = await processNextJob({ workerId: 'w-1', db });
      assert.equal(outcome.success, false);
      assert.equal(outcome.correlationId, 'fail-worker-cid');

      const dead = await inspectJob(job.jobId, { db });
      assert.equal(dead.status, 'dead_letter');
      assert.equal(dead.correlationId, 'fail-worker-cid');
      assert.equal(dead.error.correlationId, 'fail-worker-cid');
      assert.equal(dead.attempts[0].correlationId, 'fail-worker-cid');
    });
  });

  describe('Retry Path — Correlation Continuity Across Backoff & Dead-Letter Replay', () => {
    test('maintains original correlationId across worker retries and records operator retryCorrelationId', async () => {
      let attemptsSeen = [];
      registerJobHandler('payout:settle', async (_payload, ctx) => {
        attemptsSeen.push({ attempt: ctx.attemptCount, cid: getCurrentCorrelationId() });
        if (ctx.attemptCount === 1) {
          throw new Error('Transient Stellar RPC 429');
        }
        return { settled: true };
      });

      const job = await enqueueJob({
        name: 'payout:settle',
        maxAttempts: 2,
        retryConfig: { initialMs: 0, maxMs: 0, jitterFraction: 0 },
        correlationId: 'orig-payout-cid',
        db,
      });

      // Attempt 1 fails -> rescheduled pending
      const first = await processNextJob({ workerId: 'w-1', db });
      assert.equal(first.success, false);
      const afterFail = await inspectJob(job.jobId, { db });
      assert.equal(afterFail.status, 'pending');
      assert.equal(afterFail.correlationId, 'orig-payout-cid');

      // Force immediate retry and run attempt 2
      await db.collection(BACKGROUND_JOBS_COLLECTION).updateOne(
        { jobId: job.jobId },
        { $set: { scheduledFor: new Date(Date.now() - 1000) } }
      );
      const second = await processNextJob({ workerId: 'w-2', db });
      assert.equal(second.success, true);
      assert.equal(attemptsSeen.length, 2);
      assert.equal(attemptsSeen[0].cid, 'orig-payout-cid');
      assert.equal(attemptsSeen[1].cid, 'orig-payout-cid');

      // Dead-letter replay preserves original correlationId and links operator retryCorrelationId
      registerJobHandler('webhook:send', async () => {
        throw new Error('Endpoint unreachable');
      });
      const dlJob = await enqueueJob({
        name: 'webhook:send',
        maxAttempts: 1,
        correlationId: 'orig-webhook-cid',
        db,
      });
      await processNextJob({ workerId: 'w-3', db });

      const retried = await runWithCorrelationId('operator-replay-cid', () =>
        retryJob(dlJob.jobId, { actor: { id: 'ops-1', role: 'operator' }, db })
      );
      assert.equal(retried.status, 'pending');
      assert.equal(retried.correlationId, 'orig-webhook-cid');
      assert.equal(retried.lastRetryCorrelationId, 'operator-replay-cid');

      // Batch dead-letter reprocess filtered by correlationId
      await processNextJob({ workerId: 'w-4', db });
      const batch = await reprocessDeadLetters({
        correlationId: 'orig-webhook-cid',
        retryCorrelationId: 'batch-ops-cid',
        actor: { id: 'admin-1', role: 'admin' },
        db,
      });
      assert.equal(batch.retriedCount, 1);
      assert.equal(batch.retryCorrelationId, 'batch-ops-cid');
    });

    test('retryWithCorrelation keeps correlationId identical while incrementing x-attempt', async () => {
      const seen = [];
      const result = await runWithCorrelationId('rpc-retry-cid', () =>
        retryWithCorrelation(
          async (attempt, headers) => {
            seen.push({ attempt, cid: headers[CORRELATION_HEADER], xAttempt: headers[ATTEMPT_HEADER] });
            if (attempt < 2) throw new Error('ECONNRESET');
            return 'ok';
          },
          { maxAttempts: 3 }
        )
      );
      assert.equal(result, 'ok');
      assert.deepEqual(seen, [
        { attempt: 1, cid: 'rpc-retry-cid', xAttempt: '1' },
        { attempt: 2, cid: 'rpc-retry-cid', xAttempt: '2' },
      ]);
    });
  });

  describe('Authorization Path — Trace Access Control & 401/403 Correlation Stamping', () => {
    test('enforces operator/admin authorization on trace listing, inspection, and dead-letter retries', async () => {
      const job = await enqueueJob({
        name: 'email:receipt',
        correlationId: 'private-trace-001',
        db,
      });

      // Unauthorized actor rejected
      await assert.rejects(
        () => listJobs({ correlationId: 'private-trace-001', actor: { id: 'learner-1', role: 'learner' }, db }),
        CorrelationAuthorizationError
      );
      await assert.rejects(
        () => inspectJob(job.jobId, { actor: { id: 'guest-1', role: 'guest' }, db }),
        CorrelationAuthorizationError
      );
      await assert.rejects(
        () => retryJob(job.jobId, { actor: { id: 'creator-1', role: 'creator' }, db }),
        CorrelationAuthorizationError
      );

      // Authorized auditor / admin succeeds
      const listed = await listJobs({
        correlationId: 'private-trace-001',
        actor: { id: 'auditor-1', role: 'auditor' },
        db,
      });
      assert.equal(listed.total, 1);
      assert.equal(listed.jobs[0].jobId, job.jobId);

      // Resource owner can read own trace, cannot read another user's trace
      assert.equal(
        assertCorrelationAuthorized({ id: 'user-42', role: 'learner' }, { targetOwnerId: 'user-42', action: 'trace:read' }),
        true
      );
      assert.throws(
        () => assertCorrelationAuthorized({ id: 'user-42', role: 'learner' }, { targetOwnerId: 'user-99', action: 'trace:read' }),
        CorrelationAuthorizationError
      );
    });

    test('stamps x-correlation-id on 403 authorization failures from API route wrapper', async () => {
      const guarded = withCorrelation(async () => {
        assertCorrelationAuthorized({ id: 'learner-1', role: 'learner' }, { action: 'jobs:retry' });
        return new Response('ok', { status: 200 });
      });

      const res = await guarded(
        new Request('https://eduvault.app/api/admin/jobs', {
          headers: { [CORRELATION_HEADER]: 'authz-denied-403' },
        })
      );
      assert.equal(res.status, 403);
      assert.equal(res.headers.get(CORRELATION_HEADER), 'authz-denied-403');
      const body = await res.json();
      assert.equal(body.correlationId, 'authz-denied-403');
      assert.equal(body.error.code, 'CORRELATION_FORBIDDEN');
    });
  });
});
