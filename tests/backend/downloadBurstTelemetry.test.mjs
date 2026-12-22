/**
 * Tests for #1214 download burst telemetry.
 *
 * Run: npx -y tsx --test tests/backend/downloadBurstTelemetry.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_DOWNLOAD_BURST_POLICY,
  DOWNLOAD_BURST_SIGNALS,
  DownloadBurstController,
  applyBurstHeaders,
  buildBurstBlockedBody,
  downloadBurstController,
  extractClientIp,
  hashIdentifier,
  parseDownloadBurstMode,
  persistDownloadBurstSignal,
} from '../../src/lib/downloads/downloadBurstTelemetry.js';

const NOW = 1_700_000_000_000;

function makeController(overrides = {}, sink = null) {
  return new DownloadBurstController(overrides, { sink });
}

function makeResponse() {
  return { headers: new Headers() };
}

function fakeDb({ fail = false } = {}) {
  const inserted = [];
  return {
    inserted,
    collection() {
      return {
        async insertOne(doc) {
          if (fail) throw new Error('db down');
          inserted.push(doc);
          return { acknowledged: true };
        },
      };
    },
  };
}

// ── mode + identity helpers ─────────────────────────────────────────────────

test('parseDownloadBurstMode defaults to shadow and rejects unknown values', () => {
  assert.equal(parseDownloadBurstMode(undefined), 'shadow');
  assert.equal(parseDownloadBurstMode(''), 'shadow');
  assert.equal(parseDownloadBurstMode('ENFORCE'), 'enforce');
  assert.equal(parseDownloadBurstMode(' off '), 'off');
  assert.equal(parseDownloadBurstMode('enforced'), 'shadow');
  assert.equal(parseDownloadBurstMode('yes'), 'shadow');
});

test('hashIdentifier is deterministic, stable across case, and not reversible to the input', () => {
  const a = hashIdentifier('0xABC123');
  const b = hashIdentifier('  0xabc123 ');
  assert.equal(a, b);
  assert.equal(a.length, 64);
  assert.ok(!a.includes('abc123'));
  assert.notEqual(hashIdentifier('0xabc124'), a);
});

test('extractClientIp follows the trusted-proxy order and never throws on missing headers', () => {
  const headers = new Headers({
    'x-forwarded-for': '203.0.113.9, 10.0.0.1',
    'x-real-ip': '198.51.100.4',
    'x-vercel-forwarded-for': '192.0.2.7, 10.0.0.1',
  });
  assert.equal(extractClientIp(headers), '192.0.2.7');

  const noVercel = new Headers({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1' });
  assert.equal(extractClientIp(noVercel), '203.0.113.9');
  assert.equal(extractClientIp(new Headers({ 'x-real-ip': '198.51.100.4' })), '198.51.100.4');
  assert.equal(extractClientIp(new Headers()), 'unknown');
  assert.equal(extractClientIp(undefined), 'unknown');
});

// ── counting + levels ───────────────────────────────────────────────────────

test('actor window counts attempts and escalates through elevated, suspicious, blocked', () => {
  const c = makeController({ actorElevated: 2, actorSuspicious: 3, actorBlocked: 4 });
  const levels = [];
  for (let i = 0; i < 4; i += 1) {
    levels.push(
      c.evaluate({ actor: '0xaaa', ip: '1.1.1.1', materialId: 'm1', now: NOW + i, mode: 'shadow' }).level
    );
  }
  assert.deepEqual(levels, ['normal', 'elevated', 'suspicious', 'blocked']);
});

test('counts expire with the sliding window', () => {
  const c = makeController({ windowMs: 1_000, actorElevated: 2 });
  c.evaluate({ actor: '0xaaa', now: NOW, mode: 'shadow' });
  const second = c.evaluate({ actor: '0xaaa', now: NOW + 100, mode: 'shadow' });
  assert.equal(second.counts.actor, 2);
  const afterWindow = c.evaluate({ actor: '0xaaa', now: NOW + 5_000, mode: 'shadow' });
  assert.equal(afterWindow.counts.actor, 1);
  assert.equal(afterWindow.level, 'normal');
});

test('anonymous callers with no usable ip are not counted against any dimension', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 1 });
  const decision = c.evaluate({ actor: '', ip: 'unknown', route: 'x', now: NOW, mode: 'shadow' });
  assert.equal(decision.counts.actor, 0);
  assert.equal(decision.counts.ip, 0);
  assert.equal(decision.signals.length, 0);
  assert.equal(decision.level, 'normal');
});

test('a distinct-material fan-out emits DOWNLOAD_BURST_MATERIAL_FANOUT', () => {
  const c = makeController({ fanoutSuspicious: 3, fanoutBlocked: 10, actorSuspicious: 1_000, actorBlocked: 2_000, actorElevated: 1_000 });
  const seen = [];
  for (let i = 0; i < 3; i += 1) {
    seen.push(c.evaluate({ actor: '0xscraper', materialId: `m${i}`, now: NOW + i, mode: 'shadow' }));
  }
  const signals = seen.flatMap((d) => d.signals.map((s) => s.signal));
  assert.ok(signals.includes('DOWNLOAD_BURST_MATERIAL_FANOUT'));
  assert.equal(seen[2].counts.fanout, 3);
  assert.equal(seen[2].level, 'suspicious');
});

test('material fan-out is tracked per actor, not globally', () => {
  const c = makeController({ fanoutSuspicious: 2, fanoutBlocked: 5, actorSuspicious: 1_000, actorBlocked: 2_000, actorElevated: 1_000 });
  c.evaluate({ actor: '0xA', materialId: 'm1', now: NOW, mode: 'shadow' });
  const other = c.evaluate({ actor: '0xB', materialId: 'm2', now: NOW + 1, mode: 'shadow' });
  assert.equal(other.counts.fanout, 1);
  assert.equal(other.level, 'normal');
});

// ── shadow / enforce / off ──────────────────────────────────────────────────

test('shadow mode records the block but never blocks the request', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 2, actorBlocked: 3 });
  let decision;
  for (let i = 0; i < 3; i += 1) {
    decision = c.evaluate({ actor: '0xaaa', now: NOW + i, mode: 'shadow' });
  }
  assert.equal(decision.level, 'blocked');
  assert.equal(decision.wouldBlock, true);
  assert.equal(decision.allowed, true);
  assert.equal(decision.mode, 'shadow');
  assert.ok(decision.headers.limit > 0);
});

test('enforce mode answers 429 once blocked and exposes Retry-After', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 2, actorBlocked: 2 });
  c.evaluate({ actor: '0xaaa', now: NOW, mode: 'enforce' });
  const blocked = c.evaluate({ actor: '0xaaa', now: NOW + 1_000, mode: 'enforce' });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.wouldBlock, true);
  assert.equal(blocked.code, 'DOWNLOAD_RATE_LIMIT_EXCEEDED');
  assert.ok(blocked.headers.retryAfterSec >= 1);
  assert.ok(blocked.reason.includes('burst limit'));
  assert.ok(blocked.remedy);

  const body = buildBurstBlockedBody(blocked);
  assert.equal(body.code, 'DOWNLOAD_RATE_LIMIT_EXCEEDED');
  assert.equal(body.retryAfter, blocked.headers.retryAfterSec);
  assert.equal(body.resetAt, blocked.headers.resetAtEpochSec);
});

test('enforce mode still allows traffic that stays under thresholds', () => {
  const c = makeController({ actorElevated: 10, actorSuspicious: 20, actorBlocked: 30 });
  const decision = c.evaluate({ actor: '0xaaa', now: NOW, mode: 'enforce' });
  assert.equal(decision.allowed, true);
  assert.equal(decision.level, 'normal');
});

test('off mode is a no-op: no windows, no events, no signals', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 1 });
  for (let i = 0; i < 5; i += 1) {
    const d = c.evaluate({ actor: '0xaaa', ip: '1.1.1.1', materialId: 'm', now: NOW + i, mode: 'off' });
    assert.equal(d.allowed, true);
    assert.equal(d.level, 'normal');
    assert.deepEqual(d.signals, []);
  }
  assert.equal(c.getEvents({ now: NOW }).total, 0);
  assert.equal(c.actorWindows.size, 0);
});

test('setMode switches rollout mode at runtime and rejects junk', () => {
  const c = makeController();
  assert.equal(c.setMode('enforce'), 'enforce');
  assert.equal(c.setMode('off'), 'off');
  assert.equal(c.setMode('nonsense'), 'shadow');
});

// ── denial streaks ──────────────────────────────────────────────────────────

test('consecutive denials emit DOWNLOAD_DENIAL_STREAK and are scoped per subject', () => {
  const c = makeController({ denialStreakSuspicious: 2, denialStreakBlocked: 4 });
  let decision;
  for (let i = 0; i < 4; i += 1) {
    decision = c.evaluate({ actor: '0xprober', materialId: `m${i}`, denied: true, now: NOW + i, mode: 'shadow' });
  }
  assert.equal(decision.counts.denialStreak, 4);
  assert.ok(c.getEvents().events.some((e) => e.signal === 'DOWNLOAD_DENIAL_STREAK'));
  assert.ok(c.getEvents({ signal: 'DOWNLOAD_DENIAL_STREAK' }).total >= 1);
});

test('a successful authorization clears the denial streak', () => {
  const c = makeController({ denialStreakSuspicious: 2, denialStreakBlocked: 5 });
  c.evaluate({ actor: '0xaaa', denied: true, now: NOW, mode: 'shadow' });
  c.evaluate({ actor: '0xaaa', denied: true, now: NOW + 1, mode: 'shadow' });
  const ok = c.evaluate({ actor: '0xaaa', denied: false, now: NOW + 2, mode: 'shadow' });
  assert.equal(ok.counts.denialStreak, 0);
  const after = c.evaluate({ actor: '0xaaa', denied: true, now: NOW + 3, mode: 'shadow' });
  assert.equal(after.counts.denialStreak, 1);
});

// ── reset + dedupe + sinks ──────────────────────────────────────────────────

test('signals are deduped per subject/direction for the escalation cooldown', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 2, actorBlocked: 3, escalationCooldownMs: 60_000 });
  const emitted = [];
  for (let i = 0; i < 6; i += 1) {
    const d = c.evaluate({ actor: '0xaaa', now: NOW + i * 10, mode: 'shadow' });
    emitted.push(...d.signals.map((s) => `${s.signal}:${s.level}`));
  }
  // One per level, not one per request.
  assert.deepEqual(
    [...new Set(emitted)].sort(),
    ['DOWNLOAD_BURST_ACTOR:blocked', 'DOWNLOAD_BURST_ACTOR:elevated', 'DOWNLOAD_BURST_ACTOR:suspicious']
  );
  assert.equal(emitted.length, 3);
});

test('a passing cooldown allows re-emission at the same level', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 1_000, actorBlocked: 2_000, escalationCooldownMs: 1_000 });
  c.evaluate({ actor: '0xaaa', now: NOW, mode: 'shadow' });
  c.evaluate({ actor: '0xaaa', now: NOW + 10, mode: 'shadow' });
  assert.equal(c.getEvents().summaryBySignal.DOWNLOAD_BURST_ACTOR, 1, 'suppressed inside the cooldown');
  c.evaluate({ actor: '0xaaa', now: NOW + 5_000, mode: 'shadow' });
  assert.equal(c.getEvents().summaryBySignal.DOWNLOAD_BURST_ACTOR, 2, 're-emitted once the cooldown passed');
});

test('custom sink receives events and a throwing sink never breaks the request', () => {
  const seen = [];
  const ok = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 500 }, (e) => seen.push(e));
  ok.evaluate({ actor: '0xaaa', now: NOW, mode: 'shadow' });
  assert.equal(seen.length, 1);
  assert.ok(!('actor' in seen[0]));
  assert.equal(typeof seen[0].actorHash, 'string');

  const broken = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 500 }, () => {
    throw new Error('sink exploded');
  });
  const decision = broken.evaluate({ actor: '0xaaa', now: NOW, mode: 'shadow' });
  assert.ok(decision.signals.length === 1);
});

test('event buffer is bounded', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 100, escalationCooldownMs: 0 });
  for (let i = 0; i < 700; i += 1) {
    c.evaluate({ actor: `0x${i}`, now: NOW + i, mode: 'shadow' });
  }
  assert.ok(c.getEvents({ limit: 1_000 }).total <= 500);
});

test('getEvents filters by signal, dimension, material, actor hash, ip hash and window', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 100, ipElevated: 1, ipSuspicious: 1, ipBlocked: 100 });
  c.evaluate({ actor: '0xaaa', ip: '1.1.1.1', materialId: 'm1', now: NOW, mode: 'shadow' });
  c.evaluate({ actor: '0xbbb', ip: '2.2.2.2', materialId: 'm2', now: NOW + 1_000, mode: 'shadow' });

  assert.equal(c.getEvents({ actor: '0xaaa' }).total >= 1, true);
  assert.equal(c.getEvents({ ip: '2.2.2.2' }).events.every((e) => e.ipHash === hashIdentifier('2.2.2.2')), true);
  assert.equal(c.getEvents({ materialId: 'm1' }).events.every((e) => e.materialId === 'm1'), true);
  assert.equal(c.getEvents({ signal: 'DOWNLOAD_BURST_IP' }).events.every((e) => e.signal === 'DOWNLOAD_BURST_IP'), true);
  assert.equal(c.getEvents({ dimension: 'ip' }).events.every((e) => e.dimension === 'ip'), true);
  assert.equal(c.getEvents({ sinceMs: 500, now: NOW + 1_000 }).total, 2);
  assert.equal(c.getEvents({ sinceMs: 5_000, now: NOW + 1_000 }).total, 4);
  const snapshot = c.getEvents();
  assert.deepEqual(snapshot.dimensions, undefined);
  assert.ok(snapshot.summaryBySignal.DOWNLOAD_BURST_ACTOR >= 1);
  assert.ok(snapshot.summaryByLevel.suspicious >= 1);
  assert.equal(snapshot.mode, 'shadow');
});

test('reset clears a single subject and leaves others intact', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 100 });
  c.evaluate({ actor: '0xaaa', materialId: 'm1', now: NOW, mode: 'shadow' });
  c.evaluate({ actor: '0xbbb', materialId: 'm1', now: NOW + 1, mode: 'shadow' });
  c.reset({ actor: '0xaaa', clearEvents: true });

  const remaining = c.getEvents();
  assert.equal(remaining.events.every((e) => e.actorHash !== hashIdentifier('0xaaa')), true);
  assert.equal(c.actorWindows.has(hashIdentifier('0xaaa')), false);
  assert.equal(c.actorWindows.has(hashIdentifier('0xbbb')), true);

  const fresh = c.evaluate({ actor: '0xaaa', now: NOW + 2, mode: 'shadow' });
  assert.equal(fresh.counts.actor, 1);
});

test('reset without scope clears everything', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 100 });
  c.evaluate({ actor: '0xaaa', ip: '1.1.1.1', materialId: 'm1', now: NOW, mode: 'shadow' });
  const result = c.reset({});
  assert.equal(result.cleared, 'all');
  assert.equal(c.getEvents().total, 0);
  assert.equal(c.actorWindows.size, 0);
  assert.equal(c.ipWindows.size, 0);
  assert.equal(c.materialWindows.size, 0);
});

// ── generic rate-limit promotion ────────────────────────────────────────────

test('repeated generic rate-limit blocks promote to DOWNLOAD_RATE_LIMIT_BLOCKED', () => {
  const c = makeController({ rateLimitBlockSuspicious: 3 });
  const first = c.recordRateLimitBlock({ actor: '0xaaa', route: 'material-download', now: NOW, mode: 'shadow' });
  assert.equal(first.emitted, false);
  c.recordRateLimitBlock({ actor: '0xaaa', route: 'material-download', now: NOW + 1, mode: 'shadow' });
  const third = c.recordRateLimitBlock({ actor: '0xaaa', route: 'material-download', now: NOW + 2, mode: 'shadow' });
  assert.equal(third.count, 3);
  assert.equal(third.emitted, true);
  assert.equal(third.signals[0].signal, 'DOWNLOAD_RATE_LIMIT_BLOCKED');
  assert.equal(c.getEvents({ signal: 'DOWNLOAD_RATE_LIMIT_BLOCKED' }).total, 1);
});

test('rate-limit blocks are silent in off mode and without a subject', () => {
  const c = makeController({ rateLimitBlockSuspicious: 1 });
  assert.equal(c.recordRateLimitBlock({ actor: '0xaaa', now: NOW, mode: 'off' }).emitted, false);
  assert.equal(c.recordRateLimitBlock({ ip: 'unknown', now: NOW, mode: 'shadow' }).emitted, false);
  assert.equal(c.getEvents().total, 0);
});

// ── response helpers + persistence ──────────────────────────────────────────

test('applyBurstHeaders sets limits, reset, level and Retry-After without clobbering others', () => {
  const decision = {
    mode: 'enforce',
    level: 'blocked',
    headers: { limit: 120, remaining: 0, resetAtEpochSec: 1_700_000_060, retryAfterSec: 42 },
  };
  const response = applyBurstHeaders(makeResponse(), decision);
  assert.equal(response.headers.get('X-RateLimit-Limit'), '120');
  assert.equal(response.headers.get('X-RateLimit-Remaining'), '0');
  assert.equal(response.headers.get('X-RateLimit-Reset'), '1700000060');
  assert.equal(response.headers.get('Retry-After'), '42');
  assert.equal(response.headers.get('X-Download-Burst-Level'), 'blocked');
  assert.equal(response.headers.get('X-Download-Burst-Mode'), null);

  const shadow = applyBurstHeaders(makeResponse(), { ...decision, mode: 'shadow', level: 'normal', headers: { limit: 1, remaining: 1, resetAtEpochSec: 2 } });
  assert.equal(shadow.headers.get('X-Download-Burst-Mode'), 'shadow');
  assert.equal(shadow.headers.get('X-Download-Burst-Level'), null);
  assert.equal(shadow.headers.get('Retry-After'), null);

  // Defensive: missing pieces return the response untouched.
  const untouched = makeResponse();
  assert.equal(applyBurstHeaders(untouched, null), untouched);
  assert.equal(applyBurstHeaders(null, decision), null);
});

test('persistDownloadBurstSignal stores signals with a TTL and never throws', async () => {
  const db = fakeDb();
  const decision = {
    signals: [
      { signal: 'DOWNLOAD_BURST_ACTOR', level: 'blocked', actorHash: 'abc', timestamp: NOW },
    ],
  };
  const result = await persistDownloadBurstSignal(db, decision, { now: NOW, retentionMs: 1_000 });
  assert.equal(result.inserted, 1);
  assert.equal(db.inserted[0].signal, 'DOWNLOAD_BURST_ACTOR');
  assert.equal(db.inserted[0].collection, undefined);
  assert.equal(db.inserted[0].expiresAt.getTime(), NOW + 1_000);

  // no signals / no db are both no-ops
  assert.deepEqual(await persistDownloadBurstSignal(null, decision), { inserted: 0 });
  assert.deepEqual(await persistDownloadBurstSignal(db, { signals: [] }), { inserted: 0 });

  // a failing database is swallowed
  const broken = fakeDb({ fail: true });
  assert.deepEqual(await persistDownloadBurstSignal(broken, decision), { inserted: 0 });
});

test('persistDownloadBurstSignal accepts a single event or an array', async () => {
  const db = fakeDb();
  const one = await persistDownloadBurstSignal(db, { signal: 'DOWNLOAD_BURST_IP', timestamp: NOW });
  assert.equal(one.inserted, 1);
  const many = await persistDownloadBurstSignal(db, [
    { signal: 'DOWNLOAD_BURST_IP', timestamp: NOW },
    { signal: 'DOWNLOAD_BURST_ACTOR', timestamp: NOW },
  ]);
  assert.equal(many.inserted, 2);
  assert.equal(db.inserted.length, 3);
});

// ── contract / defaults ─────────────────────────────────────────────────────

test('default policy is conservative enough for real downloads and covers every dimension', () => {
  const p = DEFAULT_DOWNLOAD_BURST_POLICY;
  assert.ok(p.actorElevated < p.actorSuspicious && p.actorSuspicious < p.actorBlocked);
  assert.ok(p.ipBlocked > p.actorBlocked, 'shared NAT egress must get a higher ceiling than one account');
  assert.ok(p.actorBlocked >= 100, 'a full export of 50 materials (100 requests) must not block');
  assert.equal(typeof p.windowMs, 'number');
  assert.equal(typeof p.escalationCooldownMs, 'number');
  assert.deepEqual(
    [...DOWNLOAD_BURST_SIGNALS],
    [
      'DOWNLOAD_BURST_ACTOR',
      'DOWNLOAD_BURST_IP',
      'DOWNLOAD_BURST_MATERIAL_FANOUT',
      'DOWNLOAD_DENIAL_STREAK',
      'DOWNLOAD_RATE_LIMIT_BLOCKED',
    ]
  );
});

test('signals never carry raw identifiers', () => {
  const c = makeController({ actorElevated: 1, actorSuspicious: 1, actorBlocked: 100 });
  c.evaluate({ actor: '0xdeadbeefcafe', ip: '203.0.113.9', materialId: 'm1', now: NOW, mode: 'shadow' });
  const serialized = JSON.stringify(c.getEvents());
  assert.ok(!serialized.includes('0xdeadbeefcafe'));
  assert.ok(!serialized.includes('203.0.113.9'));
});

test('the exported singleton is a controller with the production surface', () => {
  assert.ok(downloadBurstController instanceof DownloadBurstController);
  for (const method of ['evaluate', 'recordRateLimitBlock', 'getEvents', 'reset', 'setMode', 'getPolicy']) {
    assert.equal(typeof downloadBurstController[method], 'function');
  }
});
