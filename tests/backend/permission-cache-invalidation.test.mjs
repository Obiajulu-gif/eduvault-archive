/**
 * Cache invalidation after permission changes (#1302).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBoundedCache, PUBLIC_SCOPE } from '../../src/lib/cache/boundedCache.js';
import {
  PERMISSION_CHANGE,
  PermissionInvalidationError,
  boundedCacheTarget,
  catalogCacheTarget,
  createPermissionInvalidator,
  subjectIdsOf,
  userScope,
} from '../../src/lib/cache/permissionInvalidation.js';

const ADMIN = { id: 'admin-1', role: 'admin' };
const roleChange = (subjectIds = ['u1', 'wallet1']) => ({ type: PERMISSION_CHANGE.ROLE_CHANGED, subjectIds });

function setup(options = {}) {
  const sleeps = [];
  const invalidator = createPermissionInvalidator({ sleep: async (ms) => sleeps.push(ms), ...options });
  const cache = createBoundedCache();
  invalidator.register(boundedCacheTarget('bounded', cache));
  return { invalidator, cache, sleeps };
}

describe('normal path', () => {
  it("drops every scope the subject is cached under and leaves other users' and public entries", async () => {
    const { invalidator, cache } = setup();
    cache.set('perms', { role: 'creator' }, { scope: userScope('u1') });
    cache.set('perms', { role: 'creator' }, { scope: userScope('wallet1') });
    cache.set('perms', { role: 'user' }, { scope: userScope('u2') });
    cache.set('catalog', [1], { scope: PUBLIC_SCOPE });

    const result = await invalidator.invalidate(roleChange(), { actor: ADMIN });

    assert.equal(result.ok, true);
    assert.equal(cache.get('perms', { scope: userScope('u1') }), undefined);
    assert.equal(cache.get('perms', { scope: userScope('wallet1') }), undefined);
    assert.deepEqual(cache.get('perms', { scope: userScope('u2') }), { role: 'user' });
    assert.deepEqual(cache.get('catalog', { scope: PUBLIC_SCOPE }), [1]);
  });

  it('drops material-tagged entries on a visibility change', async () => {
    const { invalidator, cache } = setup();
    cache.set('m:1', { title: 'x' }, { scope: PUBLIC_SCOPE, tags: ['material:1'] });
    cache.set('m:2', { title: 'y' }, { scope: PUBLIC_SCOPE, tags: ['material:2'] });

    await invalidator.invalidate({ type: PERMISSION_CHANGE.VISIBILITY_CHANGED, materialId: '1' }, { actor: ADMIN });

    assert.equal(cache.get('m:1', { scope: PUBLIC_SCOPE }), undefined);
    assert.ok(cache.get('m:2', { scope: PUBLIC_SCOPE }));
  });

  it('only calls targets that handle the change type', async () => {
    const { invalidator } = setup();
    let catalogCalls = 0;
    invalidator.register(catalogCacheTarget(() => { catalogCalls += 1; }));

    await invalidator.invalidate(roleChange(), { actor: ADMIN });
    assert.equal(catalogCalls, 0);

    await invalidator.invalidate({ type: PERMISSION_CHANGE.ACCOUNT_SUSPENDED, subjectIds: ['u1'] }, { actor: ADMIN });
    assert.equal(catalogCalls, 1);
  });

  it('is idempotent', async () => {
    const { invalidator, cache } = setup();
    cache.set('perms', 1, { scope: userScope('u1') });
    assert.equal((await invalidator.invalidate(roleChange(), { actor: ADMIN })).ok, true);
    assert.equal((await invalidator.invalidate(roleChange(), { actor: ADMIN })).ok, true);
  });
});

describe('failure and retry paths', () => {
  const flaky = (failures, extra = {}) => {
    let calls = 0;
    return {
      get calls() { return calls; },
      target: {
        name: 'flaky',
        invalidate: async () => {
          calls += 1;
          if (calls <= failures) throw Object.assign(new Error('redis down at 10.0.0.5'), extra);
        },
      },
    };
  };

  it('retries with exponential backoff and succeeds', async () => {
    const { invalidator, sleeps } = setup();
    const f = flaky(2);
    invalidator.register(f.target);

    const result = await invalidator.invalidate(roleChange(), { actor: ADMIN });

    assert.equal(result.ok, true);
    assert.equal(f.calls, 3);
    assert.deepEqual(sleeps, [25, 50]);
    assert.equal(invalidator.stats().pending, 0);
  });

  it('queues a target that keeps failing without throwing or leaking the error text', async () => {
    const { invalidator, cache } = setup();
    const f = flaky(Infinity, { code: 'REDIS_DOWN' });
    invalidator.register(f.target);
    cache.set('perms', 1, { scope: userScope('u1') });

    const result = await invalidator.invalidate(roleChange(), { actor: ADMIN });

    assert.equal(result.ok, false);
    assert.equal(cache.get('perms', { scope: userScope('u1') }), undefined, 'healthy targets still invalidate');
    const failed = result.results.find((r) => r.target === 'flaky');
    assert.deepEqual(failed, { target: 'flaky', attempts: 3, ok: false, reason: 'REDIS_DOWN', queued: true });
    assert.ok(!JSON.stringify(result).includes('10.0.0.5'));
  });

  it('does not retry a non-retryable failure', async () => {
    const { invalidator } = setup();
    const f = flaky(Infinity, { retryable: false });
    invalidator.register(f.target);
    await invalidator.invalidate(roleChange(), { actor: ADMIN });
    assert.equal(f.calls, 1);
  });

  it('replays queued failures once the target recovers, and de-duplicates repeats', async () => {
    const { invalidator } = setup({ maxAttempts: 1 });
    let healthy = false;
    let calls = 0;
    invalidator.register({ name: 'late', invalidate: async () => { calls += 1; if (!healthy) throw new Error('down'); } });

    await invalidator.invalidate(roleChange(['b', 'a']), { actor: ADMIN });
    await invalidator.invalidate(roleChange(['a', 'b']), { actor: ADMIN });
    assert.equal(invalidator.stats().pending, 1);

    assert.deepEqual(await invalidator.retryPending(), { cleared: 0, remaining: 1 });
    healthy = true;
    assert.deepEqual(await invalidator.retryPending(), { cleared: 1, remaining: 0 });
    assert.equal(calls, 4);
  });

  it('drops queued work for an unregistered target', async () => {
    const { invalidator } = setup({ maxAttempts: 1 });
    const unregister = invalidator.register({ name: 'gone', invalidate: async () => { throw new Error('x'); } });
    await invalidator.invalidate(roleChange(), { actor: ADMIN });
    unregister();
    assert.deepEqual(await invalidator.retryPending(), { cleared: 0, remaining: 0 });
  });

  it('bounds the pending queue and reports overflow instead of growing', async () => {
    const { invalidator } = setup({ maxAttempts: 1, maxPending: 2 });
    invalidator.register({ name: 'down', invalidate: async () => { throw new Error('x'); } });

    const results = [];
    for (const id of ['a', 'b', 'c']) results.push(await invalidator.invalidate(roleChange([id]), { actor: ADMIN }));

    assert.equal(invalidator.stats().pending, 2);
    assert.equal(invalidator.stats().dropped, 1);
    assert.equal(results[2].results.find((r) => r.target === 'down').queued, false);
  });
});

describe('authorization and validation paths', () => {
  it('rejects a caller that is neither privileged nor the subject', async () => {
    const { invalidator } = setup();
    for (const actor of [undefined, null, {}, { id: 'u9', role: 'creator' }]) {
      await assert.rejects(invalidator.invalidate(roleChange(), { actor }), (e) => e instanceof PermissionInvalidationError && e.status === 403);
    }
  });

  it('lets a user invalidate their own entries only', async () => {
    const { invalidator } = setup();
    assert.equal((await invalidator.invalidate(roleChange(['u1']), { actor: { id: 'u1', role: 'user' } })).ok, true);
    await assert.rejects(invalidator.invalidate(roleChange(['u2']), { actor: { id: 'u1', role: 'user' } }), { status: 403 });
  });

  it('rejects malformed changes before touching any cache', async () => {
    const { invalidator } = setup();
    const bad = [
      null,
      { type: 'nope', subjectIds: ['u1'] },
      { type: PERMISSION_CHANGE.ROLE_CHANGED, subjectIds: [] },
      { type: PERMISSION_CHANGE.ROLE_CHANGED, subjectIds: [''] },
      { type: PERMISSION_CHANGE.ROLE_CHANGED, subjectIds: Array.from({ length: 9 }, (_, i) => `u${i}`) },
      { type: PERMISSION_CHANGE.VISIBILITY_CHANGED },
    ];
    for (const change of bad) {
      await assert.rejects(invalidator.invalidate(change, { actor: ADMIN }), { status: 400 });
    }
  });

  it('validates registered targets', () => {
    const { invalidator } = setup();
    assert.throws(() => invalidator.register({ name: '' }), TypeError);
  });
});

describe('subjectIdsOf', () => {
  it('returns the id and the wallet in stored and lower casing, de-duplicated', () => {
    assert.deepEqual(subjectIdsOf({ _id: 'u1', walletAddress: 'GABC' }), ['u1', 'GABC', 'gabc']);
    assert.deepEqual(subjectIdsOf({ _id: 'u1' }), ['u1']);
    assert.deepEqual(subjectIdsOf(null), []);
  });
});
