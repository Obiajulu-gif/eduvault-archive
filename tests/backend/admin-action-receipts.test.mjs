import test from 'node:test';
import assert from 'node:assert/strict';
import {
  issueAdminActionReceipt,
  verifyAdminReceipt,
  AdminReceiptAuthorizationError,
} from '../../src/lib/audit/adminActionReceipts.js';

const SECRET = 'test-audit-signing-secret-32bytes!';
const admin = { id: 'admin-1', role: 'ADMIN' };

function createMemoryStore() {
  const byKey = new Map();
  return {
    async getByIdempotencyKey(key) {
      return byKey.get(key) ?? null;
    },
    async save(receipt) {
      byKey.set(receipt.idempotencyKey, receipt);
    },
  };
}

test('normal path: issues signed, hash-chained receipt and verifies cleanly', async () => {
  const store = createMemoryStore();
  const { receipt, idempotentHit } = await issueAdminActionReceipt(
    {
      action: 'REFUND_OVERRIDE',
      targetId: 'order-991',
      reason: 'Duplicate Stellar tx',
      idempotencyKey: 'idem-1',
    },
    { actor: admin, signingSecret: SECRET, store }
  );

  assert.equal(idempotentHit, false);
  assert.equal(receipt.previousReceiptHash, 'GENESIS');
  assert.deepEqual(verifyAdminReceipt(receipt, SECRET), { valid: true });
});

test('failure path: tampered receipt fails verification', async () => {
  const store = createMemoryStore();
  const { receipt } = await issueAdminActionReceipt(
    {
      action: 'CREATOR_SUSPEND',
      targetId: 'creator-42',
      idempotencyKey: 'idem-2',
    },
    { actor: admin, signingSecret: SECRET, store }
  );

  const tampered = { ...receipt, reason: 'Tampered reason' };
  const check = verifyAdminReceipt(tampered, SECRET);
  assert.equal(check.valid, false);
  assert.equal(check.reason, 'HASH_MISMATCH');
});

test('retry path: transient store failure recovers and duplicate idempotencyKey is idempotent', async () => {
  const store = createMemoryStore();
  let writes = 0;
  const flakyStore = {
    getByIdempotencyKey: store.getByIdempotencyKey,
    async save(receipt) {
      writes += 1;
      if (writes === 1) throw new Error('MONGO_TRANSIENT_TIMEOUT');
      return store.save(receipt);
    },
  };

  const first = await issueAdminActionReceipt(
    { action: 'PAYOUT_FREEZE', targetId: 'creator-7', idempotencyKey: 'idem-3' },
    { actor: admin, signingSecret: SECRET, store: flakyStore, maxRetries: 2, baseDelayMs: 1 }
  );
  assert.equal(first.attempts, 2);

  const second = await issueAdminActionReceipt(
    { action: 'PAYOUT_FREEZE', targetId: 'creator-7', idempotencyKey: 'idem-3' },
    { actor: admin, signingSecret: SECRET, store: flakyStore }
  );
  assert.equal(second.idempotentHit, true);
  assert.equal(second.receipt.receiptId, first.receipt.receiptId);
});

test('authorization path: non-admin role is rejected', async () => {
  await assert.rejects(
    () =>
      issueAdminActionReceipt(
        { action: 'REFUND_OVERRIDE', targetId: 'order-1', idempotencyKey: 'idem-4' },
        { actor: { id: 'mod-1', role: 'MODERATOR' }, signingSecret: SECRET, store: createMemoryStore() }
      ),
    (err) => err instanceof AdminReceiptAuthorizationError
  );
});
