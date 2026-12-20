/**
 * Cache invalidation after permission changes (#1302).
 *
 * A permission change (role, suspension, revoked access, visibility) must not
 * leave permission-dependent cache entries behind. Caches register as
 * targets; `invalidate()` fans a validated change out to every target that
 * handles its type, retrying each independently. A target that still fails is
 * queued (deduplicated, bounded) and replayed with `retryPending()`.
 *
 * Complexity: `invalidate` is O(T) for T registered targets, plus each
 * target's own cost (`boundedCache.invalidateScope` is O(N) in cached entries,
 * `invalidateTag` O(keys with the tag)). The pending queue is a Map capped at
 * `maxPending`, so memory is O(maxPending).
 */

export const PERMISSION_CHANGE = Object.freeze({
  ROLE_CHANGED: "role_changed",
  ACCOUNT_SUSPENDED: "account_suspended",
  ACCOUNT_REACTIVATED: "account_reactivated",
  ENTITLEMENT_REVOKED: "entitlement_revoked",
  VISIBILITY_CHANGED: "visibility_changed",
});

const CHANGE_TYPES = new Set(Object.values(PERMISSION_CHANGE));
const PRIVILEGED_ROLES = new Set(["admin", "operator", "service"]);
const MAX_SUBJECT_IDS = 8;

export class PermissionInvalidationError extends Error {
  constructor(message, code = "INVALID_PERMISSION_CHANGE", status = 400) {
    super(message);
    this.name = "PermissionInvalidationError";
    this.code = code;
    this.status = status;
  }
}

/** Every identity a user's cache scope may be keyed by: user id and wallet in stored/lower casing. */
export function subjectIdsOf(user) {
  const wallet = user?.walletAddress ? String(user.walletAddress) : null;
  return [...new Set([user?._id, wallet, wallet?.toLowerCase()].filter(Boolean).map(String))];
}

/** Cache scope used for one identity's permission-dependent entries (see boundedCache). */
export const userScope = (id) => `user:${id}`;

const isId = (value) => typeof value === "string" && value.length > 0 && value.length <= 256;

function normalizeChange(change) {
  const { type, subjectIds = [], materialId = null } = change ?? {};
  if (!CHANGE_TYPES.has(type)) throw new PermissionInvalidationError("Unknown permission change type");
  if (!Array.isArray(subjectIds) || subjectIds.length > MAX_SUBJECT_IDS || !subjectIds.every(isId)) {
    throw new PermissionInvalidationError("subjectIds must be up to 8 non-empty strings");
  }
  if (materialId !== null && !isId(materialId)) throw new PermissionInvalidationError("materialId must be a non-empty string");
  const ids = [...new Set(subjectIds)];
  if (type === PERMISSION_CHANGE.VISIBILITY_CHANGED ? !materialId : ids.length === 0) {
    throw new PermissionInvalidationError("Permission change does not identify what to invalidate");
  }
  return Object.freeze({ type, subjectIds: Object.freeze(ids), materialId });
}

/** Callers may invalidate only for themselves unless they hold an operator-level role. */
function assertAuthorized(actor, change) {
  const actorId = actor && String(actor.id ?? actor.sub ?? actor.walletAddress ?? "");
  const allowed = actor && (PRIVILEGED_ROLES.has(actor.role) || (actorId && change.subjectIds.includes(actorId)));
  if (!allowed) throw new PermissionInvalidationError("Not authorized to invalidate this permission change", "FORBIDDEN", 403);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPermissionInvalidator({ maxAttempts = 3, retryDelayMs = 25, maxPending = 1000, sleep = defaultSleep } = {}) {
  const targets = new Map();
  const pending = new Map();
  const stats = { applied: 0, failed: 0, retried: 0, dropped: 0 };

  const pendingKey = (name, change) => `${name}|${change.type}|${[...change.subjectIds].sort().join(",")}|${change.materialId ?? ""}`;

  /** Runs one target with exponential backoff; `retryable === false` stops immediately. */
  async function runTarget(target, change) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await target.invalidate(change);
        return { attempts: attempt, ok: true };
      } catch (error) {
        if (error?.retryable === false || attempt >= maxAttempts) {
          return { attempts: attempt, ok: false, reason: error?.code ?? "invalidation_failed" };
        }
        stats.retried += 1;
        await sleep(retryDelayMs * 2 ** (attempt - 1));
      }
    }
  }

  async function apply(target, change) {
    const outcome = await runTarget(target, change);
    const key = pendingKey(target.name, change);
    if (outcome.ok) {
      pending.delete(key);
      stats.applied += 1;
      return { target: target.name, ...outcome, queued: false };
    }
    stats.failed += 1;
    if (!pending.has(key) && pending.size >= maxPending) {
      stats.dropped += 1;
      return { target: target.name, ...outcome, queued: false };
    }
    pending.set(key, { target: target.name, change });
    return { target: target.name, ...outcome, queued: true };
  }

  return {
    /** Adds a cache. Returns an unregister function. */
    register(target) {
      if (!target || !isId(target.name) || typeof target.invalidate !== "function") {
        throw new TypeError("target needs a name and an invalidate function");
      }
      targets.set(target.name, target);
      return () => targets.delete(target.name);
    },

    /**
     * Invalidates every cache entry the change can affect. Throws only for an
     * invalid or unauthorized change; target failures are reported in the
     * result (`ok: false`) and queued, never thrown, so the permission change
     * that already committed is not turned into a request failure.
     */
    async invalidate(change, { actor } = {}) {
      const normalized = normalizeChange(change);
      assertAuthorized(actor, normalized);
      const applicable = [...targets.values()].filter((t) => !t.types || t.types.includes(normalized.type));
      const results = await Promise.all(applicable.map((target) => apply(target, normalized)));
      return { ok: results.every((r) => r.ok), results };
    },

    /** Replays queued failures once each. Safe to call repeatedly (invalidation is idempotent). */
    async retryPending() {
      let cleared = 0;
      for (const { target: name, change } of [...pending.values()]) {
        const target = targets.get(name);
        if (!target) {
          pending.delete(pendingKey(name, change));
          continue;
        }
        if ((await apply(target, change)).ok) cleared += 1;
      }
      return { cleared, remaining: pending.size };
    },

    stats: () => ({ ...stats, pending: pending.size, targets: targets.size }),
  };
}

/** Process-wide instance used by the permission-changing routes. */
export const permissionInvalidator = createPermissionInvalidator();

/** Target for a `createBoundedCache` instance: drops the subjects' scopes and the material's tag. */
export function boundedCacheTarget(name, cache, types) {
  return {
    name,
    types,
    async invalidate({ subjectIds, materialId }) {
      for (const id of subjectIds) cache.invalidateScope(userScope(id));
      if (materialId) cache.invalidateTag(`material:${materialId}`);
    },
  };
}

/** Target for the shared catalog cache (`invalidateCatalogCache` in cache/redis.js). */
export function catalogCacheTarget(invalidateCatalogCache) {
  return {
    name: "catalog",
    types: [PERMISSION_CHANGE.ACCOUNT_SUSPENDED, PERMISSION_CHANGE.ACCOUNT_REACTIVATED, PERMISSION_CHANGE.VISIBILITY_CHANGED],
    invalidate: () => invalidateCatalogCache(),
  };
}
