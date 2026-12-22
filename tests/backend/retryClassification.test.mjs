import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  RETRY_CATEGORY,
  RETRY_OVERRIDE_PERMISSION,
  ThirdPartyFailureError,
  authorizeAmbiguousRetry,
  classifyThirdPartyFailure,
  computeRetryDelay,
  describeClassification,
  executeWithRetry,
  parseRetryAfter,
} from '../../src/lib/resilience/retryClassification.js';
import { AppError } from '../../src/lib/errors/AppError.js';
import { getErrorCode, isKnownErrorCode } from '../../src/lib/errors/codes.js';
import { validateStableErrorCatalog } from '../../src/lib/errors/stableCodes.js';

const httpError = (status, extra = {}) => Object.assign(new Error(`HTTP ${status}`), { response: { status, ...extra } });
const netError = (code, message = code) => Object.assign(new Error(message), { code });
const noSleep = async () => {};

describe('Third-party retry classification (#1280)', () => {
  describe('normal path: classification table', () => {
    it('treats provider refusals (429 / 503) as retryable even for non-idempotent calls', () => {
      const limited = classifyThirdPartyFailure(httpError(429, { headers: { 'Retry-After': '2' } }), { provider: 'pinata' });
      assert.equal(limited.category, RETRY_CATEGORY.RATE_LIMITED);
      assert.equal(limited.retryable, true);
      assert.equal(limited.retryAfterMs, 2000);
      assert.equal(limited.stableCode, 'STORAGE_UNAVAILABLE');

      const down = classifyThirdPartyFailure(httpError(503), { provider: 'horizon' });
      assert.equal(down.category, RETRY_CATEGORY.TRANSIENT);
      assert.equal(down.retryable, true);
      assert.equal(down.stableCode, 'BLOCKCHAIN_RPC_UNAVAILABLE');
    });

    it('treats connections that were never established as safe to retry', () => {
      for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
        const c = classifyThirdPartyFailure(netError(code), { provider: 'smtp' });
        assert.equal(c.category, RETRY_CATEGORY.TRANSIENT, code);
        assert.equal(c.retryable, true, code);
        assert.equal(c.stableCode, 'SERVICE_UNAVAILABLE', code);
      }
    });

    it('retries timeouts, resets and 5xx only when the operation is idempotent', () => {
      const cases = [netError('ETIMEDOUT'), netError('ECONNRESET'), httpError(500), httpError(502), httpError(504), new Error('Horizon request timed out (8000ms)')];
      for (const error of cases) {
        assert.equal(classifyThirdPartyFailure(error, { idempotent: true }).retryable, true, error.message);
        const unsafe = classifyThirdPartyFailure(error, { idempotent: false });
        assert.equal(unsafe.category, RETRY_CATEGORY.AMBIGUOUS, error.message);
        assert.equal(unsafe.retryable, false, error.message);
        assert.equal(unsafe.requiresReconciliation, true, error.message);
        assert.equal(unsafe.stableCode, 'UPSTREAM_OUTCOME_UNKNOWN', error.message);
      }
    });

    it('defaults to non-idempotent (unsafe) when the caller does not say', () => {
      assert.equal(classifyThirdPartyFailure(netError('ETIMEDOUT')).category, RETRY_CATEGORY.AMBIGUOUS);
    });

    it('treats Stellar definitive rejections as retryable after rebuild', () => {
      const error = httpError(400, { data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } } });
      const c = classifyThirdPartyFailure(error, { provider: 'horizon' });
      assert.equal(c.retryable, true);
      assert.equal(c.reason, 'definitive_rejection_rebuild');
      assert.equal(c.errorCode, 'tx_bad_seq');
    });
  });

  describe('failure path: never retry what cannot succeed', () => {
    it('classifies definitive 4xx as permanent', () => {
      for (const status of [400, 404, 409, 410, 413, 422]) {
        const c = classifyThirdPartyFailure(httpError(status), { idempotent: true });
        assert.equal(c.category, RETRY_CATEGORY.PERMANENT, String(status));
        assert.equal(c.retryable, false);
        assert.equal(c.stableCode, 'UPSTREAM_REQUEST_REJECTED');
      }
    });

    it('honours an explicit retryable:false from lower layers', () => {
      const error = Object.assign(new Error('bad template'), { retryable: false, status: 503 });
      assert.equal(classifyThirdPartyFailure(error, { idempotent: true }).retryable, false);
    });

    it('uses an AppError\'s own retry flag and ignores its (our) HTTP status', () => {
      const conflict = classifyThirdPartyFailure(new AppError('CONFLICT_STATE'), { idempotent: true });
      assert.equal(conflict.retryable, false);
      assert.equal(conflict.status, null);
      assert.equal(conflict.stableCode, 'CONFLICT_STATE');
      assert.equal(classifyThirdPartyFailure(new AppError('SETTLEMENT_UNAVAILABLE')).retryable, true);
    });

    it('does not retry unrecognised failures (programming errors)', () => {
      const c = classifyThirdPartyFailure(new TypeError('cannot read properties of undefined'), { idempotent: true });
      assert.equal(c.category, RETRY_CATEGORY.UNKNOWN);
      assert.equal(c.retryable, false);
      assert.equal(c.stableCode, 'INTERNAL');
    });
  });

  describe('retry path: executeWithRetry', () => {
    it('retries transient failures and returns the eventual result', async () => {
      const delays = [];
      let calls = 0;
      const value = await executeWithRetry(async (attempt) => {
        calls += 1;
        if (attempt < 3) throw httpError(503);
        return 'ok';
      }, { maxAttempts: 3, sleep: async (ms) => delays.push(ms), random: () => 0.5, baseDelayMs: 100 });
      assert.equal(value, 'ok');
      assert.equal(calls, 3);
      assert.deepEqual(delays, [50, 100]);
    });

    it('stops immediately on a non-retryable failure and reports attempts', async () => {
      let calls = 0;
      await assert.rejects(
        executeWithRetry(async () => { calls += 1; throw httpError(422); }, { sleep: noSleep }),
        (error) => {
          assert.ok(error instanceof ThirdPartyFailureError);
          assert.equal(error.code, 'UPSTREAM_REQUEST_REJECTED');
          assert.equal(error.retryable, false);
          assert.equal(error.attempts.length, 1);
          assert.equal(error.cause.response.status, 422);
          return true;
        },
      );
      assert.equal(calls, 1);
    });

    it('never retries an ambiguous non-idempotent failure', async () => {
      let calls = 0;
      await assert.rejects(
        executeWithRetry(async () => { calls += 1; throw netError('ETIMEDOUT'); }, { idempotent: false, sleep: noSleep }),
        (error) => error.requiresReconciliation === true && error.code === 'UPSTREAM_OUTCOME_UNKNOWN',
      );
      assert.equal(calls, 1);
    });

    it('gives up after maxAttempts but stays retryable for a queue to reschedule', async () => {
      await assert.rejects(
        executeWithRetry(async () => { throw httpError(503); }, { maxAttempts: 2, sleep: noSleep }),
        (error) => error.retryable === true && error.attempts.length === 2,
      );
    });

    it('honours Retry-After and stops when it exceeds the delay budget', async () => {
      const delays = [];
      let calls = 0;
      await assert.rejects(
        executeWithRetry(async () => {
          calls += 1;
          throw httpError(429, { headers: { 'retry-after': '60' } });
        }, { maxTotalDelayMs: 5_000, sleep: async (ms) => delays.push(ms) }),
        (error) => error.retryable === true && error.classification.reason === 'retry_budget_exhausted',
      );
      assert.equal(calls, 1);
      assert.deepEqual(delays, []);
    });

    it('computeRetryDelay applies full jitter, a cap, and a Retry-After floor', () => {
      assert.equal(computeRetryDelay(1, { baseDelayMs: 100, random: () => 0.999 }), 99);
      assert.equal(computeRetryDelay(10, { baseDelayMs: 100, maxDelayMs: 1000, random: () => 0.5 }), 500);
      assert.equal(computeRetryDelay(1, { baseDelayMs: 100, retryAfterMs: 3000, random: () => 0.5 }), 3000);
    });

    it('parseRetryAfter accepts seconds and HTTP dates, rejects garbage', () => {
      const now = Date.parse('2026-01-01T00:00:00Z');
      assert.equal(parseRetryAfter('5', { now }), 5000);
      assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:10 GMT', { now }), 10_000);
      assert.equal(parseRetryAfter('Wed, 31 Dec 2025 00:00:00 GMT', { now }), 0);
      assert.equal(parseRetryAfter('soon', { now }), null);
      assert.equal(parseRetryAfter(undefined, { now }), null);
    });

    it('an onRetry hook that throws does not change retry behaviour', async () => {
      let calls = 0;
      const value = await executeWithRetry(async () => {
        calls += 1;
        if (calls === 1) throw netError('ECONNREFUSED');
        return 'ok';
      }, { sleep: noSleep, onRetry: () => { throw new Error('metrics down'); } });
      assert.equal(value, 'ok');
    });
  });

  describe('authorization path', () => {
    const ambiguous = classifyThirdPartyFailure(netError('ETIMEDOUT'), { provider: 'horizon', operation: 'submit' });
    const evidence = { outcome: 'not_applied', evidenceRef: 'horizon:tx/abc123 → 404' };

    it('classifies provider 401/403/407 as a credentials problem, not a user auth failure', () => {
      for (const status of [401, 403, 407]) {
        const c = classifyThirdPartyFailure(httpError(status), { provider: 'pinata', idempotent: true });
        assert.equal(c.category, RETRY_CATEGORY.CREDENTIALS);
        assert.equal(c.retryable, false);
        assert.equal(c.stableCode, 'UPSTREAM_CREDENTIALS_REJECTED');
        assert.notEqual(c.stableCode, 'AUTH_FORBIDDEN');
      }
    });

    it('requires an authenticated actor to override an ambiguous failure', async () => {
      await assert.rejects(authorizeAmbiguousRetry({ actor: null, classification: ambiguous, reconciliation: evidence }), { code: 'AUTH_UNAUTHENTICATED', status: 401 });
    });

    it('requires the retry-override permission (service tokens and creators lack it)', async () => {
      for (const role of ['service', 'creator', 'learner']) {
        await assert.rejects(
          authorizeAmbiguousRetry({ actor: { sub: 'u1', role }, classification: ambiguous, reconciliation: evidence }),
          { code: 'AUTH_FORBIDDEN', status: 403 },
          role,
        );
      }
    });

    it('requires reconciliation evidence and an ambiguous failure', async () => {
      const admin = { sub: 'admin-1', role: 'admin' };
      await assert.rejects(authorizeAmbiguousRetry({ actor: admin, classification: ambiguous, reconciliation: { outcome: 'maybe', evidenceRef: 'x' } }), { code: 'VALIDATION_FIELD' });
      await assert.rejects(authorizeAmbiguousRetry({ actor: admin, classification: ambiguous, reconciliation: { outcome: 'applied' } }), { code: 'VALIDATION_FIELD' });
      const permanent = classifyThirdPartyFailure(httpError(400));
      await assert.rejects(authorizeAmbiguousRetry({ actor: admin, classification: permanent, reconciliation: evidence }), { code: 'CONFLICT_STATE' });
    });

    it('returns an audit-ready decision for an authorized operator', async () => {
      const decidedAt = new Date('2026-12-20T00:00:00Z');
      const decision = await authorizeAmbiguousRetry({ actor: { sub: 'admin-1', role: 'admin' }, classification: ambiguous, reconciliation: evidence, clock: () => decidedAt });
      assert.deepEqual({ ...decision }, { approved: true, outcome: 'not_applied', evidenceRef: evidence.evidenceRef, retryAllowed: true, actorId: 'admin-1', decidedAt });
    });

    it('supports a custom authorize hook', async () => {
      const decision = await authorizeAmbiguousRetry({ actor: { sub: 'svc', role: 'service' }, authorize: async () => true, classification: ambiguous, reconciliation: { outcome: 'applied', evidenceRef: 'ref' } });
      assert.equal(decision.retryAllowed, false);
      assert.equal(RETRY_OVERRIDE_PERMISSION, 'operations:retry_override');
    });

    it('hides provider diagnostics from actors without operations:read', () => {
      const pub = describeClassification(ambiguous, { actor: { sub: 'u1', role: 'learner' } });
      assert.deepEqual(Object.keys(pub).sort(), ['category', 'code', 'requiresReconciliation', 'retryAfterMs', 'retryable']);
      const ops = describeClassification(ambiguous, { actor: { sub: 'svc', role: 'service' } });
      assert.equal(ops.reason, 'non_idempotent_timeout');
      assert.equal(ops.provider, 'horizon');
    });
  });

  describe('contract preservation', () => {
    it('registers the new stable codes additively and keeps the catalog valid', () => {
      for (const code of ['UPSTREAM_OUTCOME_UNKNOWN', 'UPSTREAM_CREDENTIALS_REJECTED', 'UPSTREAM_REQUEST_REJECTED']) {
        assert.ok(isKnownErrorCode(code), code);
        assert.equal(getErrorCode(code).retryable, false, code);
        assert.equal(getErrorCode(code).status, 502, code);
      }
      assert.equal(validateStableErrorCatalog().valid, true);
    });

    it('ThirdPartyFailureError keeps the dispatcher contract (retryable === false → dead-letter)', () => {
      const error = new ThirdPartyFailureError(classifyThirdPartyFailure(httpError(401)));
      assert.equal(error.retryable, false);
      assert.equal(error.toAppError().code, 'UPSTREAM_CREDENTIALS_REJECTED');
      assert.equal(classifyThirdPartyFailure(error), error.classification);
    });
  });
});
