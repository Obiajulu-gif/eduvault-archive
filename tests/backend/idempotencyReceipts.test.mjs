import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  HIGH_RISK_MUTATIONS,
  IDEMPOTENCY_RECEIPTS_COLLECTION,
  RECEIPT_STATUS,
  getIdempotencyReceipt,
  resolveOutcomeUnknownReceipt,
  scopedReceiptKey,
  verifyReceipt,
  withIdempotencyReceipt,
} from '../../src/lib/backend/idempotencyReceipts.js';
import { IDEMPOTENCY_KEYS_COLLECTION } from '../../src/lib/backend/idempotency.js';
import { ThirdPartyFailureError, classifyThirdPartyFailure } from '../../src/lib/resilience/retryClassification.js';

const SECRET = 'test-receipt-secret-0123456789abcdef';

// ---------------------------------------------------------------------------
// Minimal in-memory Mongo collection: enough query semantics for the module
// (equality, $nin, $ne; $set / $inc; upsert with duplicate-key on _id).
// ---------------------------------------------------------------------------
function matches(doc, filter) {
  return Object.entries(filter).every(([field, cond]) => {
    const value = doc[field];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('$nin' in cond) return !cond.$nin.includes(value);
      if ('$ne' in cond) return value !== cond.$ne;
    }
    return value === cond;
  });
}

function makeCollection() {
  const docs = new Map();
  const dup = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
  return {
    docs,
    failNextUpdate: false,
    async findOne(filter) {
      for (const doc of docs.values()) if (matches(doc, filter)) return structuredClone(doc);
      return null;
    },
    async insertOne(doc) {
      if (docs.has(doc._id)) throw dup();
      docs.set(doc._id, structuredClone(doc));
      return { insertedId: doc._id };
    },
    async deleteOne(filter) {
      for (const [id, doc] of docs) if (matches(doc, filter)) { docs.delete(id); return { deletedCount: 1 }; }
      return { deletedCount: 0 };
    },
    async updateOne(filter, update, { upsert = false } = {}) {
      if (this.failNextUpdate) { this.failNextUpdate = false; throw new Error('mongo write failed'); }
      for (const doc of docs.values()) {
        if (!matches(doc, filter)) continue;
        Object.assign(doc, structuredClone(update.$set || {}));
        for (const [k, n] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + n;
        return { matchedCount: 1 };
      }
      if (!upsert) return { matchedCount: 0 };
      if (docs.has(filter._id)) throw dup();
      docs.set(filter._id, { _id: filter._id, ...structuredClone(update.$set || {}) });
      return { matchedCount: 0, upsertedId: filter._id };
    },
  };
}

function makeDb() {
  const collections = new Map();
  return {
    collection(name) {
      if (!collections.has(name)) collections.set(name, makeCollection());
      return collections.get(name);
    },
  };
}

const admin = { sub: 'admin-1', role: 'admin' };
const otherAdmin = { sub: 'admin-2', role: 'admin' };
const KEY = 'approve-refund-0001';
const payload = { refundId: 'r1', reason: 'duplicate charge' };

function run(db, overrides = {}) {
  return withIdempotencyReceipt(db, {
    operation: 'refund.approve',
    key: KEY,
    actor: admin,
    payload,
    secret: SECRET,
    handler: async () => ({ status: 202, body: { success: true } }),
    ...overrides,
  });
}

const timeout = () => Object.assign(new Error('Horizon request timed out'), { code: 'ETIMEDOUT' });

describe('Idempotency receipts for high-risk mutations (#1286)', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  describe('normal path', () => {
    it('executes once, issues a signed receipt, and replays it on retry', async () => {
      let calls = 0;
      const handler = async () => { calls += 1; return { status: 202, body: { success: true, at: new Date('2026-01-01T00:00:00Z') } }; };

      const first = await run(db, { handler });
      assert.equal(first.replayed, false);
      assert.equal(first.receipt.status, RECEIPT_STATUS.COMPLETED);
      assert.match(first.receipt.receiptId, /^ikr_/);
      assert.equal(first.receipt.idempotencyKey, KEY);
      // Stored result is the JSON form the client saw (Date → ISO string).
      assert.deepEqual(first.result, { status: 202, body: { success: true, at: '2026-01-01T00:00:00.000Z' } });

      const second = await run(db, { handler });
      assert.equal(second.replayed, true);
      assert.deepEqual(second.result, first.result);
      assert.deepEqual(second.receipt, first.receipt);
      assert.equal(calls, 1);

      const stored = db.collection(IDEMPOTENCY_RECEIPTS_COLLECTION).docs.get(scopedReceiptKey('refund.approve', 'admin-1', KEY));
      assert.equal(stored.replayCount, 1);
      assert.equal(verifyReceipt(stored, { secret: SECRET }).valid, true);
    });

    it('does not expose the stored response or failure internals in the public receipt', async () => {
      const { receipt } = await run(db);
      assert.equal('response' in receipt, false);
      assert.equal('failure' in receipt, false);
      assert.equal('actorId' in receipt, false);
    });

    it('rejects the same key with a different payload', async () => {
      await run(db);
      await assert.rejects(run(db, { payload: { ...payload, reason: 'other' } }), { code: 'CONFLICT_IDEMPOTENCY_KEY', status: 409 });
    });

    it('detects tampering and refuses to replay an unverifiable receipt', async () => {
      await run(db);
      const stored = db.collection(IDEMPOTENCY_RECEIPTS_COLLECTION).docs.get(scopedReceiptKey('refund.approve', 'admin-1', KEY));
      stored.response = { status: 202, body: { success: true, amount: 1_000_000 } };
      stored.responseHash = 'forged';
      await assert.rejects(run(db), { code: 'INTERNAL' });
      assert.equal(verifyReceipt(stored, { secret: SECRET }).reason, 'signature_mismatch');
      assert.equal(verifyReceipt(stored, { secret: 'another-secret' }).valid, false);
    });

    it('re-executes after the receipt has expired', async () => {
      let calls = 0;
      const handler = async () => { calls += 1; return { n: calls }; };
      let now = new Date('2026-01-01T00:00:00Z');
      const clock = () => now;
      await run(db, { handler, clock, ttlMs: 1000 });
      now = new Date('2026-01-03T00:00:00Z'); // past receipt TTL and the 24h key TTL
      const again = await run(db, { handler, clock, ttlMs: 1000 });
      assert.equal(again.replayed, false);
      assert.equal(calls, 2);
    });
  });

  describe('failure path', () => {
    it('records a failed receipt for a definitive failure and lets the same key retry', async () => {
      let calls = 0;
      const handler = async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('HTTP 503'), { response: { status: 503 } });
        return { ok: true };
      };
      await assert.rejects(run(db, { handler }), (error) => {
        assert.equal(error.idempotencyReceipt.status, RECEIPT_STATUS.FAILED);
        assert.equal(error.retryClassification.retryable, true);
        return true;
      });
      const retry = await run(db, { handler });
      assert.equal(retry.replayed, false);
      assert.deepEqual(retry.result, { ok: true });
      assert.equal(calls, 2);
      const stored = db.collection(IDEMPOTENCY_RECEIPTS_COLLECTION).docs.get(scopedReceiptKey('refund.approve', 'admin-1', KEY));
      assert.equal(stored.executions, 2);
    });

    it('a receipt write failure after success never re-executes the mutation', async () => {
      let calls = 0;
      const handler = async () => { calls += 1; return { ok: true }; };
      db.collection(IDEMPOTENCY_RECEIPTS_COLLECTION).failNextUpdate = true;
      await assert.rejects(run(db, { handler }), /mongo write failed/);
      // The underlying idempotency record completed, so the retry replays it
      // and issues the missing receipt instead of running the handler again.
      const retry = await run(db, { handler });
      assert.equal(calls, 1);
      assert.equal(retry.receipt.status, RECEIPT_STATUS.COMPLETED);
    });

    it('fails closed when no signing secret is configured', async () => {
      const saved = { r: process.env.IDEMPOTENCY_RECEIPT_SECRET, j: process.env.JWT_SECRET };
      delete process.env.IDEMPOTENCY_RECEIPT_SECRET;
      delete process.env.JWT_SECRET;
      try {
        let calls = 0;
        await assert.rejects(run(db, { secret: undefined, handler: async () => { calls += 1; } }), { code: 'INTERNAL' });
        assert.equal(calls, 0);
      } finally {
        if (saved.r !== undefined) process.env.IDEMPOTENCY_RECEIPT_SECRET = saved.r;
        if (saved.j !== undefined) process.env.JWT_SECRET = saved.j;
      }
    });

    it('rejects unknown operations as a programming error', async () => {
      await assert.rejects(run(db, { operation: 'refund.yolo' }), TypeError);
      assert.ok(Object.isFrozen(HIGH_RISK_MUTATIONS));
    });

    it('requires a well-formed idempotency key', async () => {
      await assert.rejects(run(db, { key: undefined }), { code: 'VALIDATION_MISSING_FIELD' });
      await assert.rejects(run(db, { key: 'short' }), { code: 'VALIDATION_FIELD' });
      await assert.rejects(run(db, { key: 'has spaces in it!' }), { code: 'VALIDATION_FIELD' });
    });
  });

  describe('retry path: outcome-unknown fencing (#1280 integration)', () => {
    it('locks the key when a third-party failure is ambiguous and refuses blind retries', async () => {
      let calls = 0;
      const handler = async () => { calls += 1; throw timeout(); };
      await assert.rejects(run(db, { handler }), (error) => {
        assert.equal(error.idempotencyReceipt.status, RECEIPT_STATUS.OUTCOME_UNKNOWN);
        assert.equal(error.retryClassification.requiresReconciliation, true);
        return true;
      });
      await assert.rejects(run(db, { handler }), { code: 'UPSTREAM_OUTCOME_UNKNOWN', status: 502 });
      assert.equal(calls, 1);
    });

    it('also fences ThirdPartyFailureErrors raised by executeWithRetry', async () => {
      const handler = async () => { throw new ThirdPartyFailureError(classifyThirdPartyFailure(timeout(), { idempotent: false })); };
      await assert.rejects(run(db, { handler }));
      await assert.rejects(run(db, { handler }), { code: 'UPSTREAM_OUTCOME_UNKNOWN' });
    });

    it('a concurrent retry during the failing attempt sees in-progress, never a re-run', async () => {
      let release;
      const gate = new Promise((r) => { release = r; });
      let calls = 0;
      const handler = async () => { calls += 1; await gate; throw timeout(); };
      const first = run(db, { handler });
      await new Promise((r) => setImmediate(r));
      await assert.rejects(run(db, { handler }), { code: 'CONFLICT_IN_PROGRESS' });
      release();
      await assert.rejects(first);
      await assert.rejects(run(db, { handler }), { code: 'UPSTREAM_OUTCOME_UNKNOWN' });
      assert.equal(calls, 1);
    });

    it('operator "not_applied" resolution releases the key for one more execution', async () => {
      let calls = 0;
      const handler = async () => { calls += 1; if (calls === 1) throw timeout(); return { ok: true }; };
      const receiptId = await run(db, { handler }).catch((e) => e.idempotencyReceipt.receiptId);

      const { receipt, decision } = await resolveOutcomeUnknownReceipt(db, {
        receiptId, actor: otherAdmin, secret: SECRET,
        reconciliation: { outcome: 'not_applied', evidenceRef: 'horizon tx lookup: 404' },
      });
      assert.equal(receipt.status, RECEIPT_STATUS.SUPERSEDED);
      assert.equal(decision.actorId, 'admin-2');

      const retry = await run(db, { handler });
      assert.equal(retry.replayed, false);
      assert.deepEqual(retry.result, { ok: true });
      assert.equal(calls, 2);
      const stored = db.collection(IDEMPOTENCY_RECEIPTS_COLLECTION).docs.get(scopedReceiptKey('refund.approve', 'admin-1', KEY));
      assert.equal(stored.priorResolution.outcome, 'not_applied');
      assert.equal(stored.resolution, null);
    });

    it('operator "applied" resolution completes the receipt; retries replay and never execute', async () => {
      let calls = 0;
      const handler = async () => { calls += 1; throw timeout(); };
      const receiptId = await run(db, { handler }).catch((e) => e.idempotencyReceipt.receiptId);

      await assert.rejects(
        resolveOutcomeUnknownReceipt(db, { receiptId, actor: otherAdmin, secret: SECRET, reconciliation: { outcome: 'applied', evidenceRef: 'tx abc' } }),
        { code: 'VALIDATION_MISSING_FIELD' },
      );
      const response = { status: 202, body: { success: true, reconciled: true } };
      await resolveOutcomeUnknownReceipt(db, { receiptId, actor: otherAdmin, secret: SECRET, response, reconciliation: { outcome: 'applied', evidenceRef: 'tx abc' } });

      const replay = await run(db, { handler });
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.result, response);
      assert.equal(calls, 1);
    });

    it('cannot resolve the same receipt twice, nor a receipt that is not outcome-unknown', async () => {
      const receiptId = await run(db, { handler: async () => { throw timeout(); } }).catch((e) => e.idempotencyReceipt.receiptId);
      const args = { receiptId, actor: otherAdmin, secret: SECRET, reconciliation: { outcome: 'not_applied', evidenceRef: 'ref' } };
      await resolveOutcomeUnknownReceipt(db, args);
      await assert.rejects(resolveOutcomeUnknownReceipt(db, args), { code: 'CONFLICT_STATE' });
    });
  });

  describe('authorization path', () => {
    it('rejects unauthenticated callers before touching storage or the handler', async () => {
      let calls = 0;
      await assert.rejects(run(db, { actor: null, handler: async () => { calls += 1; } }), { code: 'AUTH_UNAUTHENTICATED', status: 401 });
      assert.equal(calls, 0);
      assert.equal(db.collection(IDEMPOTENCY_RECEIPTS_COLLECTION).docs.size, 0);
    });

    it('rejects actors lacking the mutation permission — even when a receipt exists', async () => {
      await run(db);
      await assert.rejects(run(db, { actor: { sub: 'admin-1', role: 'creator' } }), { code: 'AUTH_FORBIDDEN', status: 403 });
    });

    it('scopes keys per actor: another admin reusing a key gets their own execution, not the replay', async () => {
      let calls = 0;
      const handler = async () => { calls += 1; return { by: calls }; };
      const mine = await run(db, { handler });
      const theirs = await run(db, { handler, actor: otherAdmin });
      assert.equal(theirs.replayed, false);
      assert.notEqual(theirs.receipt.receiptId, mine.receipt.receiptId);
      assert.equal(calls, 2);
      // ...and a different payload under the same raw key is not a conflict for them.
      await run(db, { actor: { sub: 'admin-3', role: 'admin' }, payload: { refundId: 'r9' } });
    });

    it('scopes keys per operation', async () => {
      await run(db);
      const other = await run(db, { operation: 'refund.retry' });
      assert.equal(other.replayed, false);
    });

    it('honours a custom authorize hook', async () => {
      await assert.rejects(run(db, { authorize: async () => false }), { code: 'AUTH_FORBIDDEN' });
      const ok = await run(db, { actor: { sub: 'svc', role: 'service' }, authorize: async () => true });
      assert.equal(ok.replayed, false);
    });

    it('getIdempotencyReceipt: owner and operators can read, others get NOT_FOUND', async () => {
      const { receipt } = await run(db);
      const own = await getIdempotencyReceipt(db, { receiptId: receipt.receiptId, actor: admin, secret: SECRET });
      assert.equal(own.verified, true);
      assert.deepEqual(own.receipt, receipt);

      const ops = await getIdempotencyReceipt(db, { receiptId: receipt.receiptId, actor: { sub: 'svc', role: 'service' }, secret: SECRET });
      assert.equal(ops.receipt.receiptId, receipt.receiptId);

      await assert.rejects(getIdempotencyReceipt(db, { receiptId: receipt.receiptId, actor: { sub: 'u9', role: 'learner' }, secret: SECRET }), { code: 'NOT_FOUND' });
      await assert.rejects(getIdempotencyReceipt(db, { receiptId: 'ikr_missing', actor: admin, secret: SECRET }), { code: 'NOT_FOUND' });
      await assert.rejects(getIdempotencyReceipt(db, { receiptId: receipt.receiptId, actor: null }), { code: 'AUTH_UNAUTHENTICATED' });
    });

    it('resolveOutcomeUnknownReceipt requires operations:retry_override and checks before revealing existence', async () => {
      const receiptId = await run(db, { handler: async () => { throw timeout(); } }).catch((e) => e.idempotencyReceipt.receiptId);
      const reconciliation = { outcome: 'not_applied', evidenceRef: 'ref' };
      await assert.rejects(resolveOutcomeUnknownReceipt(db, { receiptId, actor: null, reconciliation, secret: SECRET }), { code: 'AUTH_UNAUTHENTICATED' });
      // The receipt owner holds admin:access only through role; a service token does not get the override.
      await assert.rejects(resolveOutcomeUnknownReceipt(db, { receiptId, actor: { sub: 'svc', role: 'service' }, reconciliation, secret: SECRET }), { code: 'AUTH_FORBIDDEN' });
      await assert.rejects(resolveOutcomeUnknownReceipt(db, { receiptId: 'ikr_nope', actor: { sub: 'svc', role: 'service' }, reconciliation, secret: SECRET }), { code: 'AUTH_FORBIDDEN' });
      await assert.rejects(resolveOutcomeUnknownReceipt(db, { receiptId: 'ikr_nope', actor: otherAdmin, reconciliation, secret: SECRET }), { code: 'NOT_FOUND' });
    });
  });

  describe('contract preservation', () => {
    it('stores receipts separately and namespaces the underlying idempotency key', async () => {
      await run(db);
      const keys = [...db.collection(IDEMPOTENCY_KEYS_COLLECTION).docs.keys()];
      assert.equal(keys.length, 1);
      assert.match(keys[0], /^receipt:[0-9a-f]{64}$/);
      assert.equal(keys.includes(KEY), false);
    });
  });
});
