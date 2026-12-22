import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectBoundaryDrift,
  validateBoundaryPayload,
  checkBoundaryWithRetry,
  ContractDriftError,
  BoundaryAuthorizationError,
} from '../../src/lib/contracts/serviceBoundaryDrift.js';

const consumerSchema = {
  version: '1.0.0',
  fields: {
    escrowId: { type: 'sorobanContractId', required: true },
    buyerAddress: { type: 'stellarPublicKey', required: true },
    amountStroops: { type: 'stroops', required: true },
    status: { type: 'string', required: true, enum: ['PENDING', 'SETTLED', 'REFUNDED'] },
  },
};

test('normal path: matching producer and consumer schemas report no drift', () => {
  const report = detectBoundaryDrift('checkout->soroban', consumerSchema, consumerSchema);
  assert.equal(report.drifted, false);
  assert.equal(report.severity, 'none');
  assert.deepEqual(report.diffs, []);
});

test('failure path: breaking drift (missing required field & narrowed enum) throws ContractDriftError', async () => {
  const driftedProducer = {
    version: '1.1.0',
    fields: {
      escrowId: { type: 'sorobanContractId', required: true },
      // buyerAddress removed
      amountStroops: { type: 'stroops', required: true },
      status: { type: 'string', required: true, enum: ['PENDING', 'SETTLED'] }, // REFUNDED removed
    },
  };

  await assert.rejects(
    () =>
      checkBoundaryWithRetry(
        'checkout->soroban',
        async () => driftedProducer,
        consumerSchema,
        { actor: { id: 'ci-1', role: 'CI_VERIFIER' } }
      ),
    (err) => err instanceof ContractDriftError && err.diffs.length === 2
  );
});

test('retry path: transient fetch failure recovers on retry', async () => {
  let calls = 0;
  const result = await checkBoundaryWithRetry(
    'checkout->soroban',
    async () => {
      calls += 1;
      if (calls < 2) throw new Error('ECONNRESET');
      return consumerSchema;
    },
    consumerSchema,
    { actor: { id: 'admin-1', role: 'ADMIN' }, maxRetries: 2, baseDelayMs: 1 }
  );

  assert.equal(result.drifted, false);
  assert.equal(result.attempts, 2);
});

test('authorization path: unauthorized actor is rejected before any fetch', async () => {
  let fetched = false;
  await assert.rejects(
    () =>
      checkBoundaryWithRetry(
        'checkout->soroban',
        async () => {
          fetched = true;
          return consumerSchema;
        },
        consumerSchema,
        { actor: { id: 'user-1', role: 'LEARNER' } }
      ),
    (err) => err instanceof BoundaryAuthorizationError
  );
  assert.equal(fetched, false);
});

test('runtime payload validation enforces Stellar StrKey and stroops formats', () => {
  const valid = validateBoundaryPayload(consumerSchema, {
    escrowId: 'C' + 'A'.repeat(55),
    buyerAddress: 'G' + 'B'.repeat(55),
    amountStroops: '10000000',
    status: 'SETTLED',
  });
  assert.equal(valid.valid, true);

  const invalid = validateBoundaryPayload(consumerSchema, {
    escrowId: 'invalid-contract',
    buyerAddress: 'G' + 'B'.repeat(55),
    amountStroops: '-5',
    status: 'SETTLED',
  });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.errors.length, 2);
});
