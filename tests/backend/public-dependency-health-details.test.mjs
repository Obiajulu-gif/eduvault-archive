/**
 * Public status dependency health details (#1309).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEPENDENCY_STATUS } from '../../src/lib/health/dependencyChecker.js';
import { createCachedReportProvider } from '../../src/lib/status/cachedReportProvider.js';
import {
  USER_STATUS,
  assertSafeForUsers,
  buildUserFacingStatus,
  createUserFacingStatusStore,
} from '../../src/lib/status/degradedDependencyStatus.js';

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const REPORTED_AT = '2026-12-20T11:59:50.000Z';
const INTERNAL = /database|stellar|horizon|soroban|mongo|pinata|10\.0\.0\.5|latestLedger|latencyMs|remediation/i;

const dep = (status, extra = {}) => ({
  status,
  message: 'mongodb://u:p@10.0.0.5 ECONNREFUSED',
  remediation: 'rotate PINATA_JWT=abc123',
  latencyMs: 4242,
  ...extra,
});
const healthy = () => ({
  database: dep(DEPENDENCY_STATUS.HEALTHY),
  stellar: dep(DEPENDENCY_STATUS.HEALTHY),
  storage: dep(DEPENDENCY_STATUS.HEALTHY),
  email: dep(DEPENDENCY_STATUS.HEALTHY),
  contracts: dep(DEPENDENCY_STATUS.HEALTHY),
});
const build = (dependencies, extra = {}) =>
  buildUserFacingStatus({ dependencyReport: { timestamp: REPORTED_AT, dependencies }, now: () => NOW, ...extra });
const component = (payload, id) => payload.components.find((c) => c.id === id);

describe('component health details — normal path', () => {
  it('lists every component as operational with no reason, fallback or retry hint', () => {
    const payload = build(healthy());
    assert.equal(payload.components.length, 5);
    for (const c of payload.components) {
      assert.equal(c.status, USER_STATUS.OPERATIONAL);
      assert.deepEqual([c.reason, c.fallback, c.retryAfterSeconds, c.observed, c.checkedAt], [null, null, 0, true, REPORTED_AT]);
    }
  });

  it('describes a degraded component with its features, fallback, retry hint and a public reason', () => {
    const payload = build({ ...healthy(), storage: dep(DEPENDENCY_STATUS.DEGRADED) });
    const storage = component(payload, 'material-delivery');
    assert.equal(storage.status, USER_STATUS.DEGRADED);
    assert.deepEqual(storage.features, ['uploads', 'downloads', 'previews']);
    assert.equal(storage.reason, 'slow');
    assert.equal(storage.retryAfterSeconds, 120);
    assert.ok(storage.fallback);
    assert.equal(component(payload, 'account-data').status, USER_STATUS.OPERATIONAL);
  });

  it('maps Stellar failover and ledger lag to distinct public reasons', () => {
    const failover = build({ ...healthy(), stellar: dep(DEPENDENCY_STATUS.DEGRADED, { failoverActive: true, latestLedger: 123 }) });
    const lagging = build({ ...healthy(), stellar: dep(DEPENDENCY_STATUS.DEGRADED, { ledgerLagSeconds: 90 }) });
    assert.equal(component(failover, 'payments-and-licensing').reason, 'running_on_backup');
    assert.equal(component(lagging, 'payments-and-licensing').reason, 'network_syncing');
  });

  it('keeps the existing payload fields unchanged', () => {
    const payload = build({ ...healthy(), database: dep(DEPENDENCY_STATUS.UNAVAILABLE) });
    assert.equal(payload.status, USER_STATUS.UNAVAILABLE);
    assert.equal(payload.suggestedStatus, 503);
    assert.ok(payload.features.length > 0 && payload.affectedAreas.includes('browsing'));
  });
});

describe('component health details — failure paths', () => {
  it('reports unreachable and service_issue reasons by dependency state', () => {
    const payload = build({ ...healthy(), database: dep(DEPENDENCY_STATUS.UNAVAILABLE), email: dep(DEPENDENCY_STATUS.MISCONFIGURED) });
    assert.equal(component(payload, 'account-data').reason, 'unreachable');
    assert.equal(component(payload, 'email-notifications').reason, 'service_issue');
  });

  it('marks components unobserved (not healthy) when the probe produced no report', () => {
    const payload = buildUserFacingStatus({ dependencyReport: null, now: () => NOW });
    for (const c of payload.components) {
      assert.deepEqual([c.observed, c.reason, c.status], [false, 'unknown', USER_STATUS.DEGRADED]);
    }
  });

  it('falls back to the observation time when the report has no valid timestamp', () => {
    const payload = buildUserFacingStatus({ dependencyReport: { timestamp: 'garbage', dependencies: healthy() }, now: () => NOW });
    assert.equal(payload.components[0].checkedAt, new Date(NOW).toISOString());
  });

  it('never publishes internal names, hosts, secrets, ledgers or latencies', () => {
    const payload = build({
      database: dep(DEPENDENCY_STATUS.UNAVAILABLE),
      stellar: dep(DEPENDENCY_STATUS.DEGRADED, { failoverActive: true, latestLedger: 99, ledgerLagSeconds: 70 }),
      storage: dep(DEPENDENCY_STATUS.MISCONFIGURED),
      email: dep(DEPENDENCY_STATUS.DEGRADED),
      contracts: dep(DEPENDENCY_STATUS.UNAVAILABLE),
    });
    assert.ok(assertSafeForUsers(payload));
    assert.ok(!INTERNAL.test(JSON.stringify(payload.components)), JSON.stringify(payload.components));
  });
});

describe('component health details — authorization path', () => {
  it('lets an operator escalate a component but never make it look healthier', async () => {
    const store = createUserFacingStatusStore({
      dependenciesProvider: async () => ({ timestamp: REPORTED_AT, dependencies: { ...healthy(), storage: dep(DEPENDENCY_STATUS.DEGRADED) } }),
      authorize: async (principal) => principal?.role === 'admin',
      now: () => NOW,
    });
    const admin = { id: 'a1', role: 'admin' };

    const escalated = await store.setOverride({ dependency: 'email', status: USER_STATUS.DEGRADED, message: 'Delayed receipts', principal: admin });
    const email = component(escalated, 'email-notifications');
    assert.deepEqual([email.status, email.reason, email.message], [USER_STATUS.DEGRADED, 'operator_notice', 'Delayed receipts']);

    await assert.rejects(store.setOverride({ dependency: 'storage', status: USER_STATUS.OPERATIONAL, principal: admin }), { code: 'STATUS_VALIDATION_ERROR' });
    await assert.rejects(store.setOverride({ dependency: 'email', status: USER_STATUS.UNAVAILABLE, principal: { id: 'u', role: 'user' } }), { status: 403 });
  });
});

describe('cached report provider — retry and failure paths', () => {
  const clock = (start = 0) => {
    let t = start;
    return { now: () => t, advance: (ms) => { t += ms; } };
  };
  const make = (probe, extra = {}) => {
    const c = clock();
    const sleeps = [];
    return { c, sleeps, get: createCachedReportProvider(probe, { now: c.now, sleep: async (ms) => sleeps.push(ms), ...extra }) };
  };

  it('reuses a fresh report and re-probes after the TTL', async () => {
    let calls = 0;
    const { c, get } = make(async () => ({ n: (calls += 1) }));
    assert.equal((await get()).report.n, 1);
    c.advance(14_999);
    assert.equal((await get()).report.n, 1);
    c.advance(1);
    assert.equal((await get()).report.n, 2);
  });

  it('shares one in-flight probe between concurrent callers', async () => {
    let calls = 0;
    const { get } = make(async () => { calls += 1; await Promise.resolve(); return { calls }; });
    const results = await Promise.all([get(), get(), get()]);
    assert.equal(calls, 1);
    assert.ok(results.every((r) => r.report.calls === 1));
  });

  it('retries a failing probe with backoff', async () => {
    let calls = 0;
    const { get, sleeps } = make(async () => { calls += 1; if (calls < 3) throw new Error('boom'); return { ok: true }; }, { maxAttempts: 3 });
    assert.deepEqual(await get(), { report: { ok: true }, stale: false, ageMs: 0 });
    assert.deepEqual(sleeps, [100, 200]);
  });

  it('serves the last report as stale when the probe keeps failing, then gives up after staleMs', async () => {
    let fail = false;
    const { c, get } = make(async () => { if (fail) throw new Error('boom'); return { ok: true }; });
    await get();
    fail = true;
    c.advance(20_000);
    const stale = await get();
    assert.deepEqual([stale.stale, stale.report, stale.ageMs], [true, { ok: true }, 20_000]);
    c.advance(120_001);
    await assert.rejects(get(), /boom/);
  });

  it('rejects without any prior report, and recovers on the next call', async () => {
    let fail = true;
    const { get } = make(async () => { if (fail) throw new Error('boom'); return { ok: true }; });
    await assert.rejects(get(), /boom/);
    fail = false;
    assert.equal((await get()).stale, false);
  });

  it('requires a probe function', () => {
    assert.throws(() => createCachedReportProvider(null), TypeError);
  });
});
