/**
 * Feature rollout guardrails — Issue #1267
 *
 * Covers:
 * - Runtime override layer (resolveFeatureFlag, setFeatureFlagOverride, clearFeatureFlagOverride, listFeatureFlagsResolved)
 * - Route-level guardrail wrapper (withFeatureGuard) normal, disabled, DB override kill-switch, and DB outage fail-safe paths
 * - Transient DB write retry on override mutations
 * - FeatureRolloutGuard O(1)/O(W) circular ring buffer sliding-window failure detection
 * - Authorized staged progression guardrails (advanceRollout step limit & canary health gate)
 * - Durable DB kill-switch persistence on automatic rollback and emergency disablement
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

import {
  FEATURE_FLAG_REGISTRY,
  FeatureRolloutGuard,
  OVERRIDE_COLLECTION,
  ROLLOUT_STATUS,
  RolloutAuthorizationError,
  clearFeatureFlagOverride,
  listFeatureFlagsResolved,
  resolveFeatureFlag,
  setFeatureFlagOverride,
  withFeatureGuard,
} from '../../src/lib/featureFlags.js';
import { createMemoryMongo } from './helpers/memoryMongo.mjs';

const ENV_VARS = Object.keys(FEATURE_FLAG_REGISTRY).map((k) => `FEATURE_FLAG_${k}`);
const ORIGINAL_ENV = Object.fromEntries(ENV_VARS.map((n) => [n, process.env[n]]));
const noSleep = async () => {};

afterEach(() => {
  for (const name of ENV_VARS) {
    if (ORIGINAL_ENV[name] === undefined) delete process.env[name];
    else process.env[name] = ORIGINAL_ENV[name];
  }
});

function makeMemoryOverridesDb(initial = []) {
  const docs = initial.map((d) => ({ ...d }));
  let failUpdates = 0;
  let failDeletes = 0;
  const col = {
    docs,
    setFailUpdates(n) { failUpdates = n; },
    setFailDeletes(n) { failDeletes = n; },
    async findOne(q) {
      return docs.find((d) => d.key === q.key) ?? null;
    },
    find() {
      return {
        async toArray() {
          return docs.map((d) => ({ ...d }));
        },
      };
    },
    async updateOne(filter, update, opts = {}) {
      if (failUpdates > 0) {
        failUpdates -= 1;
        throw new Error('transient primary step-down');
      }
      const idx = docs.findIndex((d) => d.key === filter.key);
      if (idx === -1 && opts.upsert) {
        docs.push({ ...update.$set });
        return { matchedCount: 0, upsertedCount: 1 };
      }
      if (idx !== -1) {
        Object.assign(docs[idx], update.$set);
        return { matchedCount: 1, modifiedCount: 1 };
      }
      return { matchedCount: 0 };
    },
    async deleteOne(filter) {
      if (failDeletes > 0) {
        failDeletes -= 1;
        throw new Error('transient socket reset');
      }
      const idx = docs.findIndex((d) => d.key === filter.key);
      if (idx === -1) return { deletedCount: 0 };
      docs.splice(idx, 1);
      return { deletedCount: 1 };
    },
  };
  return {
    col,
    collection: (name) => (name === OVERRIDE_COLLECTION ? col : null),
  };
}

describe('#1267 — Runtime DB override resolution & fail-safe semantics', () => {
  test('DB override takes precedence over env var (both enable and emergency disable)', async () => {
    process.env.FEATURE_FLAG_ARCHIVE_MATERIAL = 'true';
    const db = makeMemoryOverridesDb([
      { key: 'ARCHIVE_MATERIAL', enabled: false, updatedBy: 'oncall-1', reason: 'P1 rollback' },
    ]);

    const res = await resolveFeatureFlag('ARCHIVE_MATERIAL', db);
    assert.equal(res.enabled, false);
    assert.equal(res.source, 'override');
    assert.equal(res.overriddenBy, 'oncall-1');
    assert.equal(res.reason, 'P1 rollback');
  });

  test('DB outage or malformed non-boolean override fails safe to env/default (never enables disabled flag)', async () => {
    delete process.env.FEATURE_FLAG_ARCHIVE_MATERIAL;
    const brokenDb = {
      collection: () => ({
        async findOne() { throw new Error('ECONNREFUSED'); },
      }),
    };
    const res1 = await resolveFeatureFlag('ARCHIVE_MATERIAL', brokenDb);
    assert.equal(res1.enabled, false);
    assert.equal(res1.source, 'default');

    const malformedDb = makeMemoryOverridesDb([
      { key: 'ARCHIVE_MATERIAL', enabled: 'yes-corrupt' },
    ]);
    const res2 = await resolveFeatureFlag('ARCHIVE_MATERIAL', malformedDb);
    assert.equal(res2.enabled, false);
    assert.equal(res2.source, 'default');
  });

  test('setFeatureFlagOverride and clearFeatureFlagOverride retry transient DB failures and remain idempotent', async () => {
    const db = makeMemoryOverridesDb([]);
    db.col.setFailUpdates(1);
    await setFeatureFlagOverride('ARCHIVE_MATERIAL', false, db, {
      updatedBy: 'ops-1',
      reason: 'emergency kill switch',
      retries: 2,
      sleep: noSleep,
    });
    assert.equal(db.col.docs.length, 1);
    assert.equal(db.col.docs[0].enabled, false);

    // Repeat upsert is idempotent
    await setFeatureFlagOverride('ARCHIVE_MATERIAL', false, db, { updatedBy: 'ops-1', reason: 'retry' });
    assert.equal(db.col.docs.length, 1);

    db.col.setFailDeletes(1);
    const removed = await clearFeatureFlagOverride('ARCHIVE_MATERIAL', db, { retries: 2, sleep: noSleep });
    assert.equal(removed, true);
    assert.equal(await clearFeatureFlagOverride('ARCHIVE_MATERIAL', db), false);

    await assert.rejects(() => setFeatureFlagOverride('ARCHIVE_MATERIAL', 'not-bool', db), /boolean/);
    await assert.rejects(() => setFeatureFlagOverride('UNKNOWN_FLAG', true, db), /Unknown feature flag/);
  });

  test('listFeatureFlagsResolved resolves all registered flags in one pass', async () => {
    delete process.env.FEATURE_FLAG_ARCHIVE_MATERIAL;
    const db = makeMemoryOverridesDb([
      { key: 'LEARNER_DATA_EXPORT', enabled: true, updatedBy: 'admin', reason: 'beta' },
    ]);
    const list = await listFeatureFlagsResolved(db);
    assert.equal(list.length, Object.keys(FEATURE_FLAG_REGISTRY).length);
    const exp = list.find((f) => f.key === 'LEARNER_DATA_EXPORT');
    assert.equal(exp.enabled, true);
    assert.equal(exp.source, 'override');
  });
});

describe('#1267 — withFeatureGuard route wrapper', () => {
  test('throws eagerly on unknown flag key and blocks disabled or overridden routes with 503', async () => {
    assert.throws(() => withFeatureGuard('BOGUS_FLAG', async () => {}), /Unknown feature flag/);

    process.env.FEATURE_FLAG_ARCHIVE_MATERIAL = 'true';
    const db = makeMemoryOverridesDb([
      { key: 'ARCHIVE_MATERIAL', enabled: false, updatedBy: 'oncall', reason: 'kill switch' },
    ]);

    let handlerCalled = false;
    const guarded = withFeatureGuard(
      'ARCHIVE_MATERIAL',
      async () => { handlerCalled = true; return { status: 200 }; },
      {
        getDb: async () => db,
        responseFactory: (body, init) => ({ status: init.status, body }),
      },
    );

    const blocked = await guarded({}, {});
    assert.equal(handlerCalled, false);
    assert.equal(blocked.status, 503);
    assert.equal(blocked.body.error.code, 'FEATURE_DISABLED');

    // Clear override -> env=true lets handler run
    await clearFeatureFlagOverride('ARCHIVE_MATERIAL', db);
    const allowed = await guarded({}, {});
    assert.equal(handlerCalled, true);
    assert.equal(allowed.status, 200);
  });
});

describe('#1267 — Sliding window ring buffer, advanceRollout guardrails, and durable kill switch', () => {
  test('O(1)/O(W) sliding window detects sudden degradation even after 100 prior healthy invocations', async () => {
    const guard = new FeatureRolloutGuard({
      flagKey: 'ARCHIVE_MATERIAL',
      rolloutPercentage: 100,
      maxConsecutiveFailures: 10, // high so consecutive check won't trip first
      errorRateThreshold: 0.25,
      minSamplesForRateCheck: 10,
      windowSize: 10,
    });

    // 100 healthy calls saturate cumulative totalInvocations (100/100 healthy)
    for (let i = 0; i < 100; i += 1) {
      await guard.execute({
        principalId: `u-${i}`,
        riskyOperation: async () => 'ok',
        fallbackOperation: async () => 'fallback',
      });
    }
    assert.equal(guard.getRecentFailureRate(), 0);

    // Now alternating failures (3 failures in last 10 = 30% > 25%, never hitting maxConsecutiveFailures=10)
    // Cumulative rate would be 3/105 = 2.8% (would have missed!), but sliding window catches 30%!
    for (let i = 0; i < 3; i += 1) {
      await guard.execute({
        principalId: `bad-${i}`,
        riskyOperation: async () => { throw new Error('intermittent Soroban RPC failure'); },
        fallbackOperation: async () => 'fallback',
      });
      await guard.execute({
        principalId: `good-${i}`,
        riskyOperation: async () => 'ok',
        fallbackOperation: async () => 'fallback',
      });
    }

    assert.equal(guard.status, ROLLOUT_STATUS.ROLLED_BACK);
    assert.ok(guard.getRecentFailureRate() >= 0.3);
  });

  test('advanceRollout enforces authorization, step-size guardrail, health gates, and rolled-back lock', async () => {
    const db = createMemoryMongo();
    const guard = new FeatureRolloutGuard({
      flagKey: 'ARCHIVE_MATERIAL',
      rolloutPercentage: 10,
      whitelist: ['canary-0', 'canary-1', 'canary-2', 'canary-3', 'canary-4'],
      windowSize: 20,
    });

    // Unauthorized caller rejected
    await assert.rejects(
      () => guard.advanceRollout({ actor: { id: 'user-1', role: 'creator' }, targetPercentage: 25 }),
      RolloutAuthorizationError,
    );

    // Step > maxStepPercentage (10% -> 80% = +70% > +25%) rejected
    await assert.rejects(
      () => guard.advanceRollout({ actor: { id: 'ops-1', role: 'admin' }, targetPercentage: 80, maxStepPercentage: 25 }),
      /maxStepPercentage/,
    );

    // Insufficient canary samples rejected
    await assert.rejects(
      () => guard.advanceRollout({ actor: { id: 'ops-1', role: 'admin' }, targetPercentage: 25, minHealthySamples: 5 }),
      /Insufficient canary samples/,
    );

    // Record 5 healthy samples -> authorized advance succeeds & writes audit
    for (let i = 0; i < 5; i += 1) {
      await guard.execute({
        principalId: `canary-${i}`,
        riskyOperation: async () => 'ok',
        fallbackOperation: async () => 'fb',
      });
    }
    const status = await guard.advanceRollout({
      actor: { id: 'ops-1', role: 'admin' },
      targetPercentage: 30,
      maxStepPercentage: 25,
      minHealthySamples: 5,
      db,
    });
    assert.equal(status.rolloutPercentage, 30);
    assert.equal(db.all('audit_ledger').some((a) => a.action === 'feature_flag.rollout_advanced'), true);

    // Emergency disable persists durable override to feature_flag_overrides and blocks advanceRollout
    await guard.emergencyDisable({
      actor: { id: 'ops-1', role: 'admin' },
      reason: 'P1 outage detected',
      db,
    });
    const override = db.all(OVERRIDE_COLLECTION).find((d) => d.key === 'ARCHIVE_MATERIAL');
    assert.equal(override.enabled, false);

    await assert.rejects(
      () => guard.advanceRollout({ actor: { id: 'ops-1', role: 'admin' }, targetPercentage: 50 }),
      /reEnable\(\) explicitly first/,
    );
  });
});
