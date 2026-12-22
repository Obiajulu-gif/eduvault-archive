/**
 * Anomaly detection for suspicious high-impact actions (#1306).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ANOMALY_TYPES,
  createHighImpactAnomalyMonitor,
  detectHighImpactAnomalies,
} from '../../src/lib/security/highImpactAnomaly.js';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60_000).toISOString();
let n = 0;
const ev = (actor, action, ago, extra = {}) => ({ id: `e${(n += 1)}`, actor, action, createdAt: minutesAgo(ago), ...extra });
const types = (signals) => signals.map((s) => `${s.type}:${s.actor}`);

describe('normal path', () => {
  it('reports nothing for ordinary activity', () => {
    const events = [ev('admin1', 'user.suspend', 5), ev('admin1', 'refund.approved', 30), ev('admin2', 'user.role_changed', 2, { target: { id: 'u9' } })];
    assert.deepEqual(detectHighImpactAnomalies(events, { now: NOW }), []);
  });

  it('flags a burst once per actor with the densest window', () => {
    const events = Array.from({ length: 6 }, (_, i) => ev('admin1', 'user.suspend', i + 1));
    const [burst, ...rest] = detectHighImpactAnomalies(events, { now: NOW });
    assert.equal(rest.length, 0);
    assert.equal(burst.type, ANOMALY_TYPES.BURST);
    assert.equal(burst.severity, 'high');
    assert.equal(burst.count, 6);
  });

  it('escalates a very large burst to critical', () => {
    const events = Array.from({ length: 10 }, (_, i) => ev('admin1', 'refund.approved', i * 0.5));
    assert.equal(detectHighImpactAnomalies(events, { now: NOW })[0].severity, 'critical');
  });

  it('does not count actions spread outside the window as a burst', () => {
    const events = Array.from({ length: 6 }, (_, i) => ev('admin1', 'user.suspend', i * 15));
    assert.deepEqual(detectHighImpactAnomalies(events, { now: NOW, thresholds: { lookbackMs: 7_200_000 } }), []);
  });

  it('flags an identity change followed by a refund or export, but not the reverse order', () => {
    const takeover = [ev('w1', 'identity.linked', 10), ev('w1', 'learner_data.export', 4)];
    assert.deepEqual(types(detectHighImpactAnomalies(takeover, { now: NOW })), ['identity_then_money:w1']);

    const reverse = [ev('w1', 'refund.approved', 10), ev('w1', 'identity.linked', 4)];
    assert.deepEqual(detectHighImpactAnomalies(reverse, { now: NOW }), []);

    const tooLate = [ev('w1', 'identity.linked', 40), ev('w1', 'refund.settled', 4)];
    assert.deepEqual(detectHighImpactAnomalies(tooLate, { now: NOW }), []);
  });

  it('flags a self role change as critical', () => {
    const [s] = detectHighImpactAnomalies([ev('u1', 'user.role_changed', 3, { target: { type: 'user', id: 'u1' } })], { now: NOW });
    assert.deepEqual([s.type, s.severity], ['self_escalation', 'critical']);
  });

  it('orders signals by severity, then type, then actor, and never mutates its input', () => {
    const events = [
      ...Array.from({ length: 6 }, (_, i) => ev('b', 'user.suspend', i + 1)),
      ev('a', 'identity.linked', 9),
      ev('a', 'refund.settled', 8),
    ];
    const copy = JSON.stringify(events);
    assert.deepEqual(types(detectHighImpactAnomalies(events, { now: NOW })), ['identity_then_money:a', 'burst:b']);
    assert.equal(JSON.stringify(events), copy);
  });

  it('exposes ids and timestamps only, never ledger payloads', () => {
    const events = Array.from({ length: 6 }, (_, i) => ev('a', 'user.suspend', i + 1, { reason: 'secret note', result: { diff: 1 } }));
    const json = JSON.stringify(detectHighImpactAnomalies(events, { now: NOW }));
    assert.ok(!json.includes('secret note') && !json.includes('diff'));
  });
});

describe('failure and edge paths', () => {
  it('flags repeated denied attempts and keeps them out of burst counts', () => {
    const events = [ev('a', 'user.suspend', 1, { outcome: 'denied' }), ev('a', 'user.suspend', 2, { outcome: 'failed' }), ev('a', 'user.suspend', 3, { outcome: 'denied' })];
    assert.deepEqual(types(detectHighImpactAnomalies(events, { now: NOW })), ['repeated_denials:a']);
  });

  it('ignores unknown actions, missing actors, bad or future timestamps, and out-of-lookback events', () => {
    const events = [
      ev('a', 'purchase.reserved', 1), { ...ev('a', 'user.suspend', 1), actor: '' },
      { ...ev('a', 'user.suspend', 1), createdAt: 'not-a-date' },
      { ...ev('a', 'user.suspend', 1), createdAt: new Date(NOW.getTime() + 60_000).toISOString() },
      ev('a', 'user.suspend', 180), null, undefined, 'x',
    ];
    assert.deepEqual(detectHighImpactAnomalies(events, { now: NOW, thresholds: { burstCount: 0 } }), []);
    assert.deepEqual(detectHighImpactAnomalies(undefined, { now: NOW }), []);
  });

  it('keeps the newest events when over maxEvents', () => {
    const events = Array.from({ length: 50 }, (_, i) => ev('a', 'user.suspend', i * 1.2));
    const [s] = detectHighImpactAnomalies(events, { now: NOW, thresholds: { maxEvents: 8, burstCount: 5 } });
    assert.equal(s.count, 8);
  });

  it('rejects an invalid clock', () => {
    assert.throws(() => detectHighImpactAnomalies([], { now: 'nope' }), TypeError);
  });
});

describe('monitor: retry, delivery and authorization', () => {
  const ADMIN = { id: 'admin', role: 'admin' };
  const burst = () => Array.from({ length: 6 }, (_, i) => ev('a', 'user.suspend', i + 1));
  const make = (overrides = {}) => {
    const sleeps = [];
    const delivered = [];
    const monitor = createHighImpactAnomalyMonitor({
      loadEvents: async () => burst(),
      onAnomaly: async (s) => { delivered.push(s); },
      sleep: async (ms) => sleeps.push(ms),
      now: () => NOW,
      ...overrides,
    });
    return { monitor, sleeps, delivered };
  };

  it('delivers each signal once across repeated scans', async () => {
    const { monitor, delivered } = make();
    assert.equal((await monitor.scan({ actor: ADMIN })).signals.length, 1);
    assert.equal((await monitor.scan({ actor: ADMIN })).signals.length, 1);
    assert.equal(delivered.length, 1);
  });

  it('retries loading with backoff and then succeeds', async () => {
    let calls = 0;
    const { monitor, sleeps } = make({ loadEvents: async () => { calls += 1; if (calls < 3) throw new Error('db down'); return burst(); } });
    assert.equal((await monitor.scan({ actor: ADMIN })).signals.length, 1);
    assert.deepEqual(sleeps, [50, 100]);
  });

  it('surfaces the load error after the last attempt and stops on non-retryable errors', async () => {
    let calls = 0;
    const { monitor } = make({ loadEvents: async () => { calls += 1; throw new Error('db down'); } });
    await assert.rejects(monitor.scan({ actor: ADMIN }), /db down/);
    assert.equal(calls, 3);

    calls = 0;
    const fatal = make({ loadEvents: async () => { calls += 1; throw Object.assign(new Error('bad'), { retryable: false }); } });
    await assert.rejects(fatal.monitor.scan({ actor: ADMIN }), /bad/);
    assert.equal(calls, 1);
  });

  it('retries delivery on the next scan when the sink fails, without losing the signal', async () => {
    let healthy = false;
    const delivered = [];
    const { monitor } = make({ onAnomaly: async (s) => { if (!healthy) throw new Error('sink down'); delivered.push(s); } });
    const first = await monitor.scan({ actor: ADMIN });
    assert.deepEqual([first.signals.length, first.undelivered], [1, 1]);
    healthy = true;
    assert.deepEqual((await monitor.scan({ actor: ADMIN })).undelivered, 0);
    assert.equal(delivered.length, 1);
  });

  it('rejects callers that are not admin, operator or service, before loading anything', async () => {
    let loaded = false;
    const { monitor } = make({ loadEvents: async () => { loaded = true; return []; } });
    for (const actor of [undefined, null, { role: 'user' }, { role: 'creator' }]) {
      await assert.rejects(monitor.scan({ actor }), { status: 403 });
    }
    assert.equal(loaded, false);
    await monitor.scan({ actor: { role: 'service' } });
    assert.equal(loaded, true);
  });

  it('requires a loader', () => {
    assert.throws(() => createHighImpactAnomalyMonitor({}), TypeError);
  });
});
