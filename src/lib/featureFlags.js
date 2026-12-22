/**
 * src/lib/featureFlags.js
 *
 * Typed feature flag definitions with safe defaults (#797) and runtime
 * emergency-disablement overrides (#1018).
 *
 * Feature flags let maintainers stage rollout of risky behavior, compare
 * behavior between enabled/disabled cohorts, and disable a new path without a
 * redeploy (emergency rollback = flip the env var, not a code change).
 *
 * Design rules
 * ────────────
 * • Every flag has a hard-coded safe default. Missing or malformed
 *   configuration always falls back to that default — never to "enabled".
 * • Flags are read from `FEATURE_FLAG_<KEY>` environment variables so they
 *   can be changed per-environment (local / preview / production) without a
 *   code change.
 * • Runtime overrides (stored in MongoDB `feature_flag_overrides`) take
 *   precedence over env vars and are the basis for emergency disablement
 *   without a redeploy. Use `withFeatureGuard()` at route level to enforce.
 * • The registry below is the single source of truth. Adding a flag means
 *   adding one entry here; nothing else in the codebase needs to change.
 * • Synchronous `isFeatureFlagEnabled` is still safe in React components and
 *   contexts where a DB isn't available; async `resolveFeatureFlag` consults
 *   the override layer and is the correct choice for API route handlers.
 */

/**
 * @typedef {object} FeatureFlagDefinition
 * @property {string} key            - Registry key. The env var is `FEATURE_FLAG_<KEY>`.
 * @property {string} description    - What the flag controls, for operators.
 * @property {boolean} defaultValue  - Safe fallback when the env var is missing or malformed.
 * @property {string[]} [rolloutStages] - Ordered stage names for progressive rollout (informational).
 */

/**
 * The flag registry. Keys are UPPER_SNAKE_CASE; values carry the safe
 * default and a human-readable description.
 *
 * @type {Record<string, FeatureFlagDefinition>}
 */
export const FEATURE_FLAG_REGISTRY = Object.freeze({
  /**
   * Gates the critical lifecycle / recovery notifications (#776): purchase,
   * refund, entitlement, payout, suspension, and wallet-recovery events.
   * Default OFF — sending users notifications is new behavior, so it stays
   * off until a maintainer explicitly enables it per environment.
   */
  CRITICAL_LIFECYCLE_NOTIFICATIONS: {
    key: 'CRITICAL_LIFECYCLE_NOTIFICATIONS',
    description:
      'Sends in-app notifications for critical lifecycle and recovery events (purchases, refunds, entitlement changes, payouts, suspensions, wallet recovery).',
    defaultValue: false,
    rolloutStages: ['internal', 'beta', 'ga'],
  },

  /**
   * Gates the learner data export endpoint GET /api/learner-export (#790).
   * Default OFF — the export exposes purchase history and PII, so it stays
   * disabled until a maintainer explicitly enables it per environment.
   */
  LEARNER_DATA_EXPORT: {
    key: 'LEARNER_DATA_EXPORT',
    description:
      'Enables the authenticated learner data export endpoint (GET /api/learner-export).',
    defaultValue: false,
    rolloutStages: ['internal', 'beta', 'ga'],
  },

  /**
   * Gates the material archive/restore route (#1018).
   * Default OFF — archiving is new creator-facing behavior that changes
   * catalog visibility and search index state. Stays disabled until the
   * feature has been validated in a staging environment.
   *
   * Emergency disablement: set FEATURE_FLAG_ARCHIVE_MATERIAL=false in env,
   * or POST /api/admin/feature-flags with { key: "ARCHIVE_MATERIAL", enabled: false }
   * to override at runtime without a redeploy.
   */
  ARCHIVE_MATERIAL: {
    key: 'ARCHIVE_MATERIAL',
    description:
      'Enables the creator material archive/restore endpoint (POST /api/creator/materials/[id]/archive). Disabling immediately blocks new archive/restore operations without a redeploy.',
    defaultValue: false,
    rolloutStages: ['internal', 'beta', 'ga'],
  },
});

/** Env var prefix — a flag `FOO` is read from `FEATURE_FLAG_FOO`. */
const ENV_PREFIX = 'FEATURE_FLAG_';

/** MongoDB collection storing runtime emergency-disablement and rollout overrides. */
export const OVERRIDE_COLLECTION = 'feature_flag_overrides';

/** Values treated as "enabled" (case-insensitive). */
const TRUTHY = new Set(['true', '1', 'yes', 'on']);
/** Values treated as "disabled" (case-insensitive). */
const FALSY = new Set(['false', '0', 'no', 'off']);

function assertRegisteredFlag(key) {
  const definition = FEATURE_FLAG_REGISTRY[key];
  if (!definition) {
    throw new Error(`Unknown feature flag: ${key}`);
  }
  return definition;
}

async function withBoundedRetries(fn, { retries = 2, delayMs = 25, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(delayMs * 2 ** attempt);
      }
    }
  }
  throw lastError;
}

async function withOptionalTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Feature flag DB lookup timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read a single flag's current value.
 *
 * Missing or malformed configuration falls back to the flag's safe default.
 * An unrecognized key throws — a typo in a call site should fail loudly at
 * development time rather than silently evaluating to a default.
 *
 * @param {string} key - Registry key (e.g. 'CRITICAL_LIFECYCLE_NOTIFICATIONS').
 * @returns {boolean}
 */
export function isFeatureFlagEnabled(key) {
  const definition = assertRegisteredFlag(key);

  const raw = process.env[`${ENV_PREFIX}${key}`];
  if (raw === undefined || raw.trim() === '') {
    return definition.defaultValue;
  }

  const normalized = raw.trim().toLowerCase();
  if (TRUTHY.has(normalized)) return true;
  if (FALSY.has(normalized)) return false;

  // Malformed value — fall back to the safe default rather than guessing.
  return definition.defaultValue;
}

/**
 * Get the full definition plus the current evaluated value for one flag.
 *
 * @param {string} key
 * @returns {FeatureFlagDefinition & { enabled: boolean, source: 'env' | 'default' }}
 */
export function getFeatureFlag(key) {
  const definition = assertRegisteredFlag(key);

  const raw = process.env[`${ENV_PREFIX}${key}`];
  const source = raw !== undefined && raw.trim() !== '' ? 'env' : 'default';
  return { ...definition, enabled: isFeatureFlagEnabled(key), source };
}

/**
 * List every registered flag with its current value. Used by the status
 * script and by tests.
 *
 * @returns {Array<FeatureFlagDefinition & { enabled: boolean, source: 'env' | 'default' }>}
 */
export function listFeatureFlags() {
  return Object.values(FEATURE_FLAG_REGISTRY).map((definition) =>
    getFeatureFlag(definition.key),
  );
}

/**
 * Resolve a single flag with precedence: DB override -> env var -> safe default.
 *
 * Fail-safe invariant: if DB is unavailable, times out, or stores a malformed
 * non-boolean override, falls back to env/default and NEVER accidentally enables
 * a disabled flag.
 *
 * @param {string} key
 * @param {object|null} db
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ enabled: boolean, source: 'override' | 'env' | 'default', overriddenBy: string|null, reason: string|null, updatedAt: Date|string|null }>}
 */
export async function resolveFeatureFlag(key, db, { timeoutMs = 2000 } = {}) {
  const base = getFeatureFlag(key);

  if (!db || typeof db.collection !== 'function') {
    return {
      enabled: base.enabled,
      source: base.source,
      overriddenBy: null,
      reason: null,
      updatedAt: null,
    };
  }

  try {
    const col = db.collection(OVERRIDE_COLLECTION);
    if (!col || typeof col.findOne !== 'function') {
      return { enabled: base.enabled, source: base.source, overriddenBy: null, reason: null, updatedAt: null };
    }
    const override = await withOptionalTimeout(col.findOne({ key }), timeoutMs);
    if (override && typeof override.enabled === 'boolean') {
      return {
        enabled: override.enabled,
        source: 'override',
        overriddenBy: override.updatedBy ?? null,
        reason: override.reason ?? null,
        updatedAt: override.updatedAt ?? null,
      };
    }
  } catch {
    // DB failure falls back safely to env/default (never enables a disabled flag).
  }

  return {
    enabled: base.enabled,
    source: base.source,
    overriddenBy: null,
    reason: null,
    updatedAt: null,
  };
}

/**
 * Persist a runtime override (emergency disablement or staged enablement) with
 * idempotent atomic upsert and bounded retries on transient DB errors.
 *
 * @param {string} key
 * @param {boolean} enabled
 * @param {object} db
 * @param {{ updatedBy?: string|null, reason?: string|null, retries?: number, delayMs?: number, sleep?: Function }} [options]
 */
export async function setFeatureFlagOverride(key, enabled, db, options = {}) {
  assertRegisteredFlag(key);
  if (typeof enabled !== 'boolean') {
    throw new TypeError(`enabled must be a boolean for feature flag ${key}`);
  }
  if (!db || typeof db.collection !== 'function') {
    throw new Error('Database handle is required to set a feature flag override');
  }

  const { updatedBy = null, reason = null, retries = 2, delayMs = 25, sleep } = options;
  const col = db.collection(OVERRIDE_COLLECTION);
  const doc = {
    key,
    enabled,
    updatedBy: updatedBy ?? null,
    reason: reason ?? null,
    updatedAt: new Date(),
  };

  await withBoundedRetries(
    () => col.updateOne({ key }, { $set: doc }, { upsert: true }),
    { retries, delayMs, sleep },
  );

  return doc;
}

/**
 * Remove a runtime override so the flag reverts cleanly to env var / safe default.
 * Returns true if an override existed and was deleted, false otherwise (idempotent).
 *
 * @param {string} key
 * @param {object} db
 * @param {{ retries?: number, delayMs?: number, sleep?: Function }} [options]
 * @returns {Promise<boolean>}
 */
export async function clearFeatureFlagOverride(key, db, options = {}) {
  assertRegisteredFlag(key);
  if (!db || typeof db.collection !== 'function') {
    throw new Error('Database handle is required to clear a feature flag override');
  }

  const { retries = 2, delayMs = 25, sleep } = options;
  const col = db.collection(OVERRIDE_COLLECTION);
  const res = await withBoundedRetries(() => col.deleteOne({ key }), { retries, delayMs, sleep });
  return Boolean(res?.deletedCount > 0);
}

/**
 * List all registered flags with DB overrides resolved.
 * Uses a single O(K) collection scan + Map index when supported by the DB driver
 * (avoiding N+1 round-trips), and falls back cleanly for minimal test doubles.
 *
 * @param {object|null} db
 * @returns {Promise<Array<FeatureFlagDefinition & { enabled: boolean, source: 'override' | 'env' | 'default', overriddenBy: string|null, reason: string|null, updatedAt: Date|string|null }>>}
 */
export async function listFeatureFlagsResolved(db) {
  const definitions = Object.values(FEATURE_FLAG_REGISTRY);

  if (db && typeof db.collection === 'function') {
    const col = db.collection(OVERRIDE_COLLECTION);
    if (col && typeof col.find === 'function') {
      try {
        const docs = await col.find({}).toArray();
        const byKey = new Map();
        for (const doc of docs) {
          if (doc && typeof doc.key === 'string' && typeof doc.enabled === 'boolean') {
            byKey.set(doc.key, doc);
          }
        }
        return definitions.map((def) => {
          const override = byKey.get(def.key);
          if (override) {
            return {
              ...def,
              enabled: override.enabled,
              source: 'override',
              overriddenBy: override.updatedBy ?? null,
              reason: override.reason ?? null,
              updatedAt: override.updatedAt ?? null,
            };
          }
          const base = getFeatureFlag(def.key);
          return { ...base, overriddenBy: null, reason: null, updatedAt: null };
        });
      } catch {
        // Fall through to safe per-flag fallback
      }
    }
  }

  return Promise.all(
    definitions.map(async (def) => {
      const resolved = await resolveFeatureFlag(def.key, db);
      return { ...def, ...resolved };
    }),
  );
}

/**
 * Route-level feature guardrail wrapper.
 * Validates the flag key eagerly at wrap time, evaluates DB override -> env -> default
 * at request time, and fails closed with 503 FEATURE_DISABLED when off.
 *
 * @param {string} key
 * @param {Function} handler
 * @param {{ getDb?: Function, responseFactory?: Function }} [deps]
 */
export function withFeatureGuard(key, handler, deps = {}) {
  assertRegisteredFlag(key);
  if (typeof handler !== 'function') {
    throw new TypeError('withFeatureGuard requires a route handler function');
  }

  return async function featureGuardedRoute(request, context) {
    let db = null;
    try {
      const dbLoader = deps.getDb || (await import('@/lib/mongodb')).getDb;
      db = await dbLoader();
    } catch {
      db = null;
    }

    const resolved = await resolveFeatureFlag(key, db);
    if (!resolved.enabled) {
      const body = {
        error: {
          code: 'FEATURE_DISABLED',
          message: `Feature ${key} is currently disabled.`,
          retryable: false,
        },
      };
      if (typeof deps.responseFactory === 'function') {
        return deps.responseFactory(body, { status: 503 });
      }
      const { NextResponse } = await import('next/server');
      return NextResponse.json(body, { status: 503 });
    }

    return handler(request, context);
  };
}

// Rollout guard exports (#964, #1152, #1267)
export {
  FeatureRolloutGuard,
  ROLLOUT_STATUS,
  ROLLOUT_AUTHORIZED_ROLES,
  RolloutAuthorizationError,
  assertRolloutGuardAuthorized,
  computePrincipalBucket,
} from './featureFlags/rolloutGuard.js';

