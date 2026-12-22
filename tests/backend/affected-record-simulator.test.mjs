import test from 'node:test';
import assert from 'node:assert/strict';
import {
  simulatePolicyWithPreviews,
  PolicySimulationError,
  PolicyAuthorizationError,
} from '../../src/lib/policies/affectedRecordSimulator.js';

const auditor = { id: 'auditor-1', role: 'AUDITOR' };
const sampleRecords = [
  { id: 'mat-1', status: 'PUBLISHED', priceStroops: 500, creatorVerified: true },
  { id: 'mat-2', status: 'PUBLISHED', priceStroops: 2000, creatorVerified: true },
  { id: 'mat-3', status: 'PUBLISHED', priceStroops: 100, creatorVerified: false },
];

test('normal path: simulates MIN_PRICE_STROOPS with bounded previews and no mutation', async () => {
  const snapshot = JSON.stringify(sampleRecords);
  const res = await simulatePolicyWithPreviews(
    { policyType: 'MIN_PRICE_STROOPS', params: { minStroops: 1000 }, previewLimit: 1 },
    { actor: auditor, fetchRecords: async () => sampleRecords }
  );

  assert.equal(res.dryRun, true);
  assert.equal(res.totalEvaluated, 3);
  assert.equal(res.affectedCount, 2);
  assert.equal(res.previews.length, 1);
  assert.equal(res.previewsTruncated, true);
  assert.equal(res.previews[0].after.status, 'NEEDS_PRICE_REVIEW');
  assert.equal(JSON.stringify(sampleRecords), snapshot); // non-mutating
});

test('failure path: unknown policyType throws PolicySimulationError', async () => {
  await assert.rejects(
    () =>
      simulatePolicyWithPreviews(
        { policyType: 'NON_EXISTENT_POLICY' },
        { actor: auditor, fetchRecords: async () => sampleRecords }
      ),
    (err) => err instanceof PolicySimulationError && err.code === 'UNKNOWN_POLICY_TYPE'
  );
});

test('retry path: transient fetchRecords failure recovers on retry', async () => {
  let calls = 0;
  const res = await simulatePolicyWithPreviews(
    { policyType: 'REQUIRE_VERIFIED_CREATOR' },
    {
      actor: auditor,
      maxRetries: 2,
      baseDelayMs: 1,
      fetchRecords: async () => {
        calls += 1;
        if (calls < 2) throw new Error('DB_READ_TIMEOUT');
        return sampleRecords;
      },
    }
  );
  assert.equal(res.affectedCount, 1);
  assert.equal(res.attempts, 2);
});

test('authorization path: unauthorized role is rejected', async () => {
  await assert.rejects(
    () =>
      simulatePolicyWithPreviews(
        { policyType: 'REQUIRE_VERIFIED_CREATOR' },
        { actor: { id: 'learner-1', role: 'LEARNER' }, fetchRecords: async () => sampleRecords }
      ),
    (err) => err instanceof PolicyAuthorizationError
  );
});
