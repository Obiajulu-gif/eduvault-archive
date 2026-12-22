/**
 * Rate-limit telemetry for suspicious download bursts (#1214).
 *
 * Today download traffic is only covered by two independent, unconnected
 * mechanisms:
 *
 *   - `lib/api/hardening.js` → `withApiHardening`'s generic sliding-window
 *     limit on `/api/materials/download/[id]`, and
 *   - `/api/download` (capability issuance), which has **no** per-caller
 *     limit at all beyond the per-capability byte quota.
 *
 * Neither of them tells anybody that a burst happened. A 429 from
 * `withApiHardening` writes one `rate_limit_blocked` audit line and that is
 * the end of it: no subject identity, no material dimension, no burst size,
 * no pattern (scrape across many materials vs. hammering one), and no signal
 * an operator or dashboard can alert on. This module is that missing layer.
 *
 * It is deliberately a *telemetry* layer first:
 *
 *   1. Every download attempt (issuance or capability verification) is
 *      recorded against three dimensions inside a sliding window:
 *        - `actor`    — the authenticated wallet/account, hashed
 *        - `ip`       — the client address, hashed
 *        - `material` — the target material id (not personal data)
 *   2. Above configurable thresholds it emits structured signals
 *      (`DOWNLOAD_BURST_ACTOR`, `DOWNLOAD_BURST_IP`,
 *      `DOWNLOAD_BURST_MATERIAL_FANOUT`, `DOWNLOAD_DENIAL_STREAK`,
 *      `DOWNLOAD_RATE_LIMIT_BLOCKED`) to a pluggable sink, so the existing
 *      log/metrics pipeline can alert on them.
 *   3. Escalation is deduped: one signal per subject+direction per
 *      escalation level per cooldown, so a sustained burst produces a small,
 *      bounded number of signals instead of one per request.
 *   4. `DOWNLOAD_BURST_TELEMETRY_MODE` picks the rollout:
 *        - `shadow` (default) — evaluate and emit, never block. This keeps
 *          today's behaviour byte-for-byte and lets thresholds be tuned
 *          against real traffic first.
 *        - `enforce` — additionally answer 429 with `Retry-After` once the
 *          `block` threshold is crossed.
 *        - `off` — instant rollback / no-op (no windows, no signals).
 *
 * No raw IP address, wallet address, capability token, or signed URL is ever
 * stored or emitted: subjects are SHA-256 hashed with an optional
 * `DOWNLOAD_BURST_HASH_SALT`, and only hashes, counts, thresholds and
 * material ids leave this module. That mirrors `lib/downloads/accessLog.js`
 * and `lib/checkout/checkoutAbuseControl.js`'s audit-safety rules.
 *
 * Runbook: docs/download-burst-telemetry.md
 */

import { createHash } from 'node:crypto';

/** Mongo collection used by `persistDownloadBurstSignal`. */
export const DOWNLOAD_BURST_SIGNAL_COLLECTION = 'download_burst_signals';

/** Signals this module can emit. */
export const DOWNLOAD_BURST_SIGNALS = Object.freeze([
  'DOWNLOAD_BURST_ACTOR',
  'DOWNLOAD_BURST_IP',
  'DOWNLOAD_BURST_MATERIAL_FANOUT',
  'DOWNLOAD_DENIAL_STREAK',
  'DOWNLOAD_RATE_LIMIT_BLOCKED',
]);

/** Dimensions an attempt is counted against. */
export const DOWNLOAD_BURST_DIMENSIONS = Object.freeze(['actor', 'ip', 'material']);

/** Escalation levels, ordered. */
export const DOWNLOAD_BURST_LEVELS = Object.freeze([
  'normal',
  'elevated',
  'suspicious',
  'blocked',
]);

/**
 * Defaults are sized for a *client* doing a handful of downloads: one
 * download is normally two requests (issuance + verify), so 120 actor
 * attempts/min is ~60 distinct downloads/min from a single account, well
 * above any plausible human pace and comfortably above a legitimate
 * bulk-export client, while a scraper looping `GET /api/download` saturates
 * it in seconds.
 */
export const DEFAULT_DOWNLOAD_BURST_POLICY = Object.freeze({
  windowMs: 60_000,
  // actor dimension
  actorElevated: 30,
  actorSuspicious: 60,
  actorBlocked: 120,
  // ip dimension (higher: a campus/NAT egress legitimately shares an address)
  ipElevated: 60,
  ipSuspicious: 120,
  ipBlocked: 240,
  // distinct materials touched by one actor inside the window
  fanoutSuspicious: 20,
  fanoutBlocked: 40,
  // consecutive authorization denials for one subject
  denialStreakSuspicious: 5,
  denialStreakBlocked: 15,
  // how long a subject+direction must stay quiet before re-emitting a signal
  // at the same level (prevents signal storms on a sustained burst)
  escalationCooldownMs: 60_000,
  // consecutive generic rate-limit blocks (hardening layer) that promote to a
  // DOWNLOAD_RATE_LIMIT_BLOCKED signal
  rateLimitBlockSuspicious: 3,
});

const MAX_TRACKED_SUBJECTS = 5_000;
const MAX_TRACKED_MATERIALS = 5_000;
const MAX_DENIAL_SUBJECTS = 5_000;
const MAX_EVENTS = 500;
const LEVEL_RANK = Object.freeze(
  DOWNLOAD_BURST_LEVELS.reduce((acc, level, index) => ({ ...acc, [level]: index }), {})
);

/**
 * Parse the rollout mode. Anything unrecognised falls back to `shadow` so a
 * typo in an env var can never silently start blocking paying customers.
 */
export function parseDownloadBurstMode(raw = process.env.DOWNLOAD_BURST_TELEMETRY_MODE) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'off' || value === 'shadow' || value === 'enforce') return value;
  return 'shadow';
}

/** SHA-256 a subject identifier. Never call the sink with a raw value. */
export function hashIdentifier(value) {
  const salt = process.env.DOWNLOAD_BURST_HASH_SALT || 'eduvault:download-burst';
  return createHash('sha256')
    .update(`${salt}:${String(value ?? '').trim().toLowerCase()}`)
    .digest('hex');
}

/** Resolve the client address using the same trust order as `clientKey`. */
export function extractClientIp(headersLike) {
  const get = (name) =>
    typeof headersLike?.get === 'function' ? headersLike.get(name) : headersLike?.[name];
  const vercel = get('x-vercel-forwarded-for');
  if (vercel) return String(vercel).split(',')[0].trim();
  const trustedProxyCount = Number.parseInt(process.env.TRUSTED_PROXY_COUNT, 10);
  if (trustedProxyCount > 0) {
    const realIp = get('x-real-ip');
    if (realIp) return String(realIp).trim();
  }
  const forwarded = get('x-forwarded-for');
  if (forwarded) return String(forwarded).split(',')[0].trim();
  const realIp = get('x-real-ip');
  if (realIp) return String(realIp).trim();
  return 'unknown';
}

function normalizeSubject(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

function pruneWindow(timestamps, cutoff) {
  let drop = 0;
  while (drop < timestamps.length && timestamps[drop] <= cutoff) drop += 1;
  if (drop > 0) timestamps.splice(0, drop);
  return timestamps;
}

function evictIfNeeded(map, maxEntries = MAX_TRACKED_SUBJECTS) {
  if (map.size < maxEntries) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

function highestLevel(candidates) {
  return candidates.reduce(
    (worst, level) => (LEVEL_RANK[level] > LEVEL_RANK[worst] ? level : worst),
    'normal'
  );
}

/** Threshold comparison for one dimension: returns the level that count implies. */
function levelForCount(count, elevated, suspicious, blocked) {
  if (count >= blocked) return 'blocked';
  if (count >= suspicious) return 'suspicious';
  if (count >= elevated) return 'elevated';
  return 'normal';
}

/**
 * Stateful burst tracker. One process-wide instance is exported at the bottom
 * (`downloadBurstController`); tests construct their own.
 */
export class DownloadBurstController {
  constructor(overrides = {}, options = {}) {
    this.policy = { ...DEFAULT_DOWNLOAD_BURST_POLICY, ...(overrides || {}) };
    this.sink = options.sink || null;
    this.actorWindows = new Map();
    this.ipWindows = new Map();
    this.materialWindows = new Map();
    this.actorMaterials = new Map();
    this.denialStates = new Map();
    this.rateLimitStates = new Map();
    this.signaled = new Map();
    this.events = [];
  }

  getPolicy() {
    return { ...this.policy };
  }

  /**
   * Record one download attempt and return the burst decision.
   *
   * ctx: { actor, ip, materialId, route, method, denied, now, mode }
   *
   * `mode` defaults to `DOWNLOAD_BURST_TELEMETRY_MODE`; `options.mode` on the
   * controller overrides it (used by the admin reset endpoint and tests).
   */
  evaluate(ctx = {}) {
    const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
    const mode = ctx.mode || this.mode || parseDownloadBurstMode();
    const policy = this.policy;

    const actor = normalizeSubject(ctx.actor);
    const ip = normalizeSubject(ctx.ip);
    const materialId = typeof ctx.materialId === 'string' ? ctx.materialId.trim() : '';

    const actorHash = actor ? hashIdentifier(actor) : undefined;
    const ipHash = ip && ip !== 'unknown' ? hashIdentifier(ip) : undefined;

    if (mode === 'off') {
      return {
        allowed: true,
        wouldBlock: false,
        mode,
        level: 'normal',
        signals: [],
        headers: {},
      };
    }

    const cutoff = now - policy.windowMs;

    // ── count this attempt
    let actorCount = 0;
    if (actorHash) {
      const window = pruneWindow(this.actorWindows.get(actorHash) || [], cutoff);
      window.push(now);
      evictIfNeeded(this.actorWindows);
      this.actorWindows.set(actorHash, window);
      actorCount = window.length;
    }

    let ipCount = 0;
    if (ipHash) {
      const window = pruneWindow(this.ipWindows.get(ipHash) || [], cutoff);
      window.push(now);
      evictIfNeeded(this.ipWindows);
      this.ipWindows.set(ipHash, window);
      ipCount = window.length;
    }

    let materialCount = 0;
    if (materialId) {
      const window = pruneWindow(this.materialWindows.get(materialId) || [], cutoff);
      window.push(now);
      evictIfNeeded(this.materialWindows, MAX_TRACKED_MATERIALS);
      this.materialWindows.set(materialId, window);
      materialCount = window.length;
    }

    // ── distinct-material fan-out per actor (scrape signature)
    let fanout = 0;
    if (actorHash && materialId) {
      let seen = this.actorMaterials.get(actorHash);
      if (!seen) {
        evictIfNeeded(this.actorMaterials);
        seen = new Map();
        this.actorMaterials.set(actorHash, seen);
      }
      for (const [id, ts] of seen.entries()) {
        if (ts <= cutoff) seen.delete(id);
      }
      seen.set(materialId, now);
      fanout = seen.size;
    }

    // ── denial streak (entitlement probing: many denials, few successes)
    let denialCount = 0;
    if (actorHash || ipHash) {
      const subjectKey = actorHash || ipHash;
      const state = this.denialStates.get(subjectKey);
      if (ctx.denied === true) {
        const fresh = state && now - state.lastAt <= policy.windowMs;
        denialCount = (fresh ? state.count : 0) + 1;
        evictIfNeeded(this.denialStates, MAX_DENIAL_SUBJECTS);
        this.denialStates.set(subjectKey, { count: denialCount, lastAt: now });
      } else if (state) {
        // A successful authorization clears the streak: one good download
        // must not keep the account marked suspicious.
        this.denialStates.delete(subjectKey);
      }
    }

    const actorLevel = levelForCount(
      actorCount,
      policy.actorElevated,
      policy.actorSuspicious,
      policy.actorBlocked
    );
    const ipLevel = levelForCount(
      ipCount,
      policy.ipElevated,
      policy.ipSuspicious,
      policy.ipBlocked
    );
    const fanoutLevel = levelForCount(fanout, Number.POSITIVE_INFINITY, policy.fanoutSuspicious, policy.fanoutBlocked);
    const denialLevel = levelForCount(
      denialCount,
      Number.POSITIVE_INFINITY,
      policy.denialStreakSuspicious,
      policy.denialStreakBlocked
    );

    const level = highestLevel([actorLevel, ipLevel, fanoutLevel, denialLevel]);

    const base = {
      timestamp: now,
      mode,
      route: ctx.route || '',
      method: ctx.method || 'GET',
      actorHash,
      ipHash,
      materialId: materialId || undefined,
      counts: { actor: actorCount, ip: ipCount, material: materialCount, fanout, denialStreak: denialCount },
      thresholds: {
        actor: { elevated: policy.actorElevated, suspicious: policy.actorSuspicious, blocked: policy.actorBlocked },
        ip: { elevated: policy.ipElevated, suspicious: policy.ipSuspicious, blocked: policy.ipBlocked },
        fanout: { suspicious: policy.fanoutSuspicious, blocked: policy.fanoutBlocked },
        denialStreak: { suspicious: policy.denialStreakSuspicious, blocked: policy.denialStreakBlocked },
      },
    };

    const signals = [];
    const consider = (signal, dimension, signalLevel, subject, reason) => {
      if (signalLevel === 'normal') return;
      if (!this._shouldEmit(`${signal}:${subject}:${signalLevel}`, now)) return;
      signals.push(
        this._recordSignal({ ...base, signal, dimension, level: signalLevel, subject, reason })
      );
    };

    if (actorHash) {
      consider(
        'DOWNLOAD_BURST_ACTOR',
        'actor',
        actorLevel,
        actorHash,
        `${actorCount} download requests from one account in ${Math.round(policy.windowMs / 1000)}s`
      );
    }
    if (ipHash) {
      consider(
        'DOWNLOAD_BURST_IP',
        'ip',
        ipLevel,
        ipHash,
        `${ipCount} download requests from one client address in ${Math.round(policy.windowMs / 1000)}s`
      );
    }
    if (actorHash && materialId) {
      consider(
        'DOWNLOAD_BURST_MATERIAL_FANOUT',
        'actor',
        fanoutLevel,
        `${actorHash}:${materialId}`,
        `one account touched ${fanout} distinct materials in ${Math.round(policy.windowMs / 1000)}s`
      );
    }
    if (actorHash || ipHash) {
      consider(
        'DOWNLOAD_DENIAL_STREAK',
        actorHash ? 'actor' : 'ip',
        denialLevel,
        (actorHash || ipHash) + ':' + Math.floor(now / policy.windowMs),
        `${denialCount} consecutive download authorization denials`
      );
    }

    const enforced = mode === 'enforce';
    const blocked = level === 'blocked';
    const oldest = [this.actorWindows.get(actorHash)?.[0], this.ipWindows.get(ipHash)?.[0]]
      .filter((ts) => typeof ts === 'number')
      .sort((a, b) => a - b)[0];
    const resetAt = typeof oldest === 'number' ? oldest + policy.windowMs : now + policy.windowMs;

    return {
      allowed: !(enforced && blocked),
      wouldBlock: blocked,
      mode,
      level,
      signals,
      code: blocked ? 'DOWNLOAD_RATE_LIMIT_EXCEEDED' : undefined,
      reason: blocked
        ? `Download burst limit exceeded for ${actorCount} account / ${ipCount} address requests in ${Math.round(policy.windowMs / 1000)}s.`
        : undefined,
      remedy: blocked
        ? 'Back off and retry after the window resets, or contact support if this is a legitimate bulk export.'
        : undefined,
      headers: {
        limit: actorHash ? policy.actorBlocked : policy.ipBlocked,
        remaining: Math.max(0, (actorHash ? policy.actorBlocked : policy.ipBlocked) - (actorHash ? actorCount : ipCount)),
        resetAtEpochSec: Math.ceil(resetAt / 1000),
        retryAfterSec: blocked ? Math.max(1, Math.ceil((resetAt - now) / 1000)) : undefined,
      },
      counts: base.counts,
    };
  }

  /**
   * Record a block produced by the generic hardening layer
   * (`withApiHardening`), which has no notion of download subjects. Enough
   * consecutive blocks promote to a DOWNLOAD_RATE_LIMIT_BLOCKED signal so the
   * existing 429s stop being invisible.
   */
  recordRateLimitBlock(ctx = {}) {
    const now = typeof ctx.now === 'number' ? ctx.now : Date.now();
    const mode = ctx.mode || this.mode || parseDownloadBurstMode();
    const actor = normalizeSubject(ctx.actor);
    const ip = normalizeSubject(ctx.ip);
    const subjectHash = actor ? hashIdentifier(actor) : ip && ip !== 'unknown' ? hashIdentifier(ip) : undefined;

    if (mode === 'off' || !subjectHash) {
      return { emitted: false, mode, signals: [] };
    }

    const state = this.rateLimitStates.get(subjectHash);
    const count = (state && now - state.lastAt <= this.policy.windowMs ? state.count : 0) + 1;
    evictIfNeeded(this.rateLimitStates);
    this.rateLimitStates.set(subjectHash, { count, lastAt: now });

    const signals = [];
    if (count >= this.policy.rateLimitBlockSuspicious && this._shouldEmit(`DOWNLOAD_RATE_LIMIT_BLOCKED:${subjectHash}`, now)) {
      signals.push(
        this._recordSignal({
          timestamp: now,
          mode,
          route: ctx.route || '',
          method: ctx.method || 'GET',
          signal: 'DOWNLOAD_RATE_LIMIT_BLOCKED',
          dimension: actor ? 'actor' : 'ip',
          level: 'suspicious',
          actorHash: actor ? subjectHash : undefined,
          ipHash: actor ? undefined : subjectHash,
          counts: { rateLimitBlocks: count },
          reason: `${count} download requests rejected by the generic rate limiter`,
        })
      );
    }

    return { emitted: signals.length > 0, mode, signals, count };
  }

  /** Read recorded signals. */
  getEvents(options = {}) {
    const now = typeof options.now === 'number' ? options.now : Date.now();
    let filtered = [...this.events];

    if (options.signal) filtered = filtered.filter((e) => e.signal === options.signal);
    if (options.dimension) filtered = filtered.filter((e) => e.dimension === options.dimension);
    if (options.materialId) filtered = filtered.filter((e) => e.materialId === options.materialId);
    if (options.actor) {
      const actorHash = hashIdentifier(normalizeSubject(options.actor));
      filtered = filtered.filter((e) => e.actorHash === actorHash);
    }
    if (options.ip) {
      const ipHash = hashIdentifier(normalizeSubject(options.ip));
      filtered = filtered.filter((e) => e.ipHash === ipHash);
    }
    if (options.sinceMs && options.sinceMs > 0) {
      const cutoff = now - options.sinceMs;
      filtered = filtered.filter((e) => e.timestamp >= cutoff);
    }

    const summaryBySignal = {};
    const summaryByDimension = {};
    const summaryByLevel = {};
    for (const event of filtered) {
      summaryBySignal[event.signal] = (summaryBySignal[event.signal] || 0) + 1;
      summaryByDimension[event.dimension] = (summaryByDimension[event.dimension] || 0) + 1;
      summaryByLevel[event.level] = (summaryByLevel[event.level] || 0) + 1;
    }

    const limit = options.limit && options.limit > 0 ? options.limit : 100;
    return {
      mode: options.mode || this.mode || parseDownloadBurstMode(),
      policy: this.getPolicy(),
      events: filtered.slice(0, limit),
      total: filtered.length,
      summaryBySignal,
      summaryByDimension,
      summaryByLevel,
    };
  }

  /**
   * Clear windows and/or recorded signals. Used for false-positive recovery
   * and for rolling back the `enforce` mode without a redeploy (see runbook).
   */
  reset(options = {}) {
    const actorHash = options.actor ? hashIdentifier(normalizeSubject(options.actor)) : undefined;
    const ipHash = options.ip && normalizeSubject(options.ip) !== 'unknown'
      ? hashIdentifier(normalizeSubject(options.ip))
      : undefined;
    const materialId = typeof options.materialId === 'string' && options.materialId ? options.materialId : undefined;

    if (!actorHash && !ipHash && !materialId) {
      this.actorWindows.clear();
      this.ipWindows.clear();
      this.materialWindows.clear();
      this.actorMaterials.clear();
      this.denialStates.clear();
      this.rateLimitStates.clear();
      this.signaled.clear();
      if (options.clearEvents !== false) this.events.length = 0;
      return { cleared: 'all' };
    }

    if (actorHash) {
      this.actorWindows.delete(actorHash);
      this.actorMaterials.delete(actorHash);
      this.denialStates.delete(actorHash);
      this.rateLimitStates.delete(actorHash);
      for (const key of [...this.signaled.keys()]) {
        if (key.includes(actorHash)) this.signaled.delete(key);
      }
    }
    if (ipHash) {
      this.ipWindows.delete(ipHash);
      this.denialStates.delete(ipHash);
      this.rateLimitStates.delete(ipHash);
      for (const key of [...this.signaled.keys()]) {
        if (key.includes(ipHash)) this.signaled.delete(key);
      }
    }
    if (materialId) {
      this.materialWindows.delete(materialId);
      for (const seen of this.actorMaterials.values()) seen.delete(materialId);
    }

    if (options.clearEvents) {
      this.events = this.events.filter((event) => {
        if (actorHash && event.actorHash === actorHash) return false;
        if (ipHash && event.ipHash === ipHash) return false;
        if (materialId && event.materialId === materialId) return false;
        return true;
      });
    }

    return { cleared: { actorHash, ipHash, materialId } };
  }

  /** Force a rollout mode on this controller (admin rollback switch). */
  setMode(mode) {
    this.mode = mode === 'off' || mode === 'enforce' || mode === 'shadow' ? mode : 'shadow';
    return this.mode;
  }

  _shouldEmit(key, now) {
    const last = this.signaled.get(key);
    if (typeof last === 'number' && now - last < this.policy.escalationCooldownMs) return false;
    this.signaled.set(key, now);
    return true;
  }

  _recordSignal(signal) {
    const event = {
      ...signal,
      id: `dl_burst_${signal.timestamp}_${Math.random().toString(36).slice(2, 8)}`,
    };
    this.events.unshift(event);
    if (this.events.length > MAX_EVENTS) this.events.pop();

    // Sink failure must never break a download.
    try {
      if (typeof this.sink === 'function') {
        this.sink(event);
      } else {
        console.info('[download-burst]', JSON.stringify(event));
      }
    } catch (err) {
      console.error('[download-burst] telemetry sink failed:', err);
    }

    return event;
  }
}

/** Copy rate-limit headers onto a NextResponse, mirroring the checkout layer. */
export function applyBurstHeaders(response, decision) {
  if (!response?.headers || !decision?.headers) return response;
  const { limit, remaining, resetAtEpochSec, retryAfterSec } = decision.headers;
  if (typeof limit === 'number') response.headers.set('X-RateLimit-Limit', String(limit));
  if (typeof remaining === 'number') response.headers.set('X-RateLimit-Remaining', String(remaining));
  if (typeof resetAtEpochSec === 'number') response.headers.set('X-RateLimit-Reset', String(resetAtEpochSec));
  if (decision.mode === 'shadow') response.headers.set('X-Download-Burst-Mode', 'shadow');
  if (decision.level && decision.level !== 'normal') response.headers.set('X-Download-Burst-Level', decision.level);
  if (retryAfterSec !== undefined) response.headers.set('Retry-After', String(retryAfterSec));
  return response;
}

/** 429 body for `enforce` mode. */
export function buildBurstBlockedBody(decision) {
  return {
    error: decision.reason || 'Too many download requests.',
    code: decision.code || 'DOWNLOAD_RATE_LIMIT_EXCEEDED',
    dimension: 'actor',
    limit: decision.headers?.limit,
    resetAt: decision.headers?.resetAtEpochSec,
    ...(decision.headers?.retryAfterSec !== undefined
      ? { retryAfter: decision.headers.retryAfterSec }
      : {}),
    remedy: decision.remedy,
  };
}

/**
 * Persist one signal so it survives a process restart and can be queried
 * later by an incident review. Never throws: telemetry persistence must not
 * fail a download.
 */
export async function persistDownloadBurstSignal(db, decisionOrEvent, options = {}) {
  const events = Array.isArray(decisionOrEvent)
    ? decisionOrEvent
    : decisionOrEvent?.signals?.length
      ? decisionOrEvent.signals
      : decisionOrEvent?.signal
        ? [decisionOrEvent]
        : [];

  if (!events.length || !db) return { inserted: 0 };

  const collection = options.collection || DOWNLOAD_BURST_SIGNAL_COLLECTION;
  const retentionMs = options.retentionMs ?? 30 * 24 * 60 * 60 * 1000;
  const now = typeof options.now === 'number' ? options.now : Date.now();

  let inserted = 0;
  for (const event of events) {
    try {
      await db.collection(collection).insertOne({
        ...event,
        expiresAt: new Date(now + retentionMs),
        createdAt: new Date(now),
      });
      inserted += 1;
    } catch (err) {
      console.error('[download-burst] failed to persist burst signal:', err);
    }
  }
  return { inserted };
}

export const downloadBurstController = new DownloadBurstController();
