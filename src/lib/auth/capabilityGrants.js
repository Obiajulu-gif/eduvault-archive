import { randomUUID } from 'node:crypto';
import {
  SENSITIVE_ACTIONS,
  DEFAULT_CAPABILITY_TTL_MS,
  MAX_CAPABILITY_TTL_MS,
  MIN_CAPABILITY_TTL_MS,
} from './sensitiveCapabilityToken.js';

/**
 * Expiring Capability Grants for Sensitive Actions (issue #1243)
 *
 * `sensitiveCapabilityToken.js` mints stateless, single-use signed tokens.
 * This module adds the server-side counterpart: a grant ledger that records
 * *who* granted *which* sensitive action on *which* target to *whom*, for how
 * long, and how many times it may be exercised.
 *
 * Lifecycle:
 *
 *     grant() ──► active ──► beginUse() ──► commitUse()  ──► (exhausted when uses run out)
 *                   │                  └──► releaseUse() ──► use returned (rollback / retry)
 *                   ├──► renew()   (extends expiry, never past the absolute lifetime cap)
 *                   ├──► revoke() / revokeAllForGrantee()  ──► revoked
 *                   └──► time passes ──► expired
 *
 * Guarantees:
 *   - Grants are default-deny: every check verifies grantee, action, target,
 *     constraints, expiry, revocation and remaining uses.
 *   - Uses are reserved before the guarded action runs and committed after it
 *     succeeds. A failed action releases its reservation so the caller can
 *     retry without losing a use.
 *   - Retries carrying the same `operationId` never consume a second use.
 *   - Reservations whose lease lapses (caller crashed mid-action) are treated
 *     as consumed: the outcome is unknown, so the ledger fails closed.
 *   - Grant issuance is idempotent per (grantor, idempotencyKey).
 *   - Every state change emits an audit event without constraint values.
 */

export const GRANT_STATUS = Object.freeze({
  ACTIVE: 'active',
  EXHAUSTED: 'exhausted',
  REVOKED: 'revoked',
  EXPIRED: 'expired',
});

export const GRANT_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'CAPABILITY_GRANT_INVALID_INPUT',
  UNAUTHENTICATED: 'CAPABILITY_GRANT_UNAUTHENTICATED',
  FORBIDDEN: 'CAPABILITY_GRANT_FORBIDDEN',
  STEP_UP_REQUIRED: 'CAPABILITY_GRANT_STEP_UP_REQUIRED',
  NOT_FOUND: 'CAPABILITY_GRANT_NOT_FOUND',
  EXPIRED: 'CAPABILITY_GRANT_EXPIRED',
  REVOKED: 'CAPABILITY_GRANT_REVOKED',
  EXHAUSTED: 'CAPABILITY_GRANT_EXHAUSTED',
  SCOPE_MISMATCH: 'CAPABILITY_GRANT_SCOPE_MISMATCH',
  CONSTRAINT_VIOLATION: 'CAPABILITY_GRANT_CONSTRAINT_VIOLATION',
  IDEMPOTENCY_CONFLICT: 'CAPABILITY_GRANT_IDEMPOTENCY_CONFLICT',
  OPERATION_IN_PROGRESS: 'CAPABILITY_GRANT_OPERATION_IN_PROGRESS',
  USE_NOT_FOUND: 'CAPABILITY_GRANT_USE_NOT_FOUND',
  LIFETIME_EXCEEDED: 'CAPABILITY_GRANT_LIFETIME_EXCEEDED',
  CAPACITY_EXCEEDED: 'CAPABILITY_GRANT_CAPACITY_EXCEEDED',
});

/** A non-admin must have re-authenticated this recently to obtain or renew a grant. */
export const STEP_UP_WINDOW_MS = 5 * 60 * 1000;
/** No grant may live longer than this from creation, regardless of renewals. */
export const MAX_GRANT_LIFETIME_MS = 4 * MAX_CAPABILITY_TTL_MS;
export const DEFAULT_MAX_USES = 1;
export const MAX_USES_LIMIT = 25;
/** How long a reserved use may stay pending before it is considered consumed. */
export const DEFAULT_USE_LEASE_MS = 60 * 1000;
/** Terminal grants are kept this long for audit before being pruned. */
export const DEFAULT_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Default TTL per action, kept inside the token module's bounds. */
export const ACTION_DEFAULT_TTL_MS = Object.freeze({
  [SENSITIVE_ACTIONS.PAYOUT_REQUEST]: 5 * 60 * 1000,
  [SENSITIVE_ACTIONS.PAYOUT_SETTLE]: 15 * 60 * 1000,
  [SENSITIVE_ACTIONS.WALLET_UPDATE]: 5 * 60 * 1000,
  [SENSITIVE_ACTIONS.MATERIAL_DELETE]: 5 * 60 * 1000,
  [SENSITIVE_ACTIONS.MATERIAL_ARCHIVE]: 10 * 60 * 1000,
  [SENSITIVE_ACTIONS.QUARANTINE_OVERRIDE]: 10 * 60 * 1000,
  [SENSITIVE_ACTIONS.LEARNER_DATA_EXPORT]: 15 * 60 * 1000,
  [SENSITIVE_ACTIONS.ACCOUNT_DELETE]: 5 * 60 * 1000,
  [SENSITIVE_ACTIONS.REFUND_INITIATE]: 10 * 60 * 1000,
  [SENSITIVE_ACTIONS.ROLE_ESCALATE]: 5 * 60 * 1000,
  [SENSITIVE_ACTIONS.MAINTAINER_CONFIRMATION]: 10 * 60 * 1000,
  [SENSITIVE_ACTIONS.DOWNLOAD_ACCESS]: 15 * 60 * 1000,
});

/** Actions only an admin may grant, and never to themselves. */
const ADMIN_ONLY_ACTIONS = new Set([
  SENSITIVE_ACTIONS.PAYOUT_SETTLE,
  SENSITIVE_ACTIONS.QUARANTINE_OVERRIDE,
  SENSITIVE_ACTIONS.ROLE_ESCALATE,
  SENSITIVE_ACTIONS.MAINTAINER_CONFIRMATION,
]);

/** Actions where an admin must not be both grantor and grantee (separation of duties). */
const NO_SELF_GRANT_ACTIONS = new Set([
  SENSITIVE_ACTIONS.ROLE_ESCALATE,
  SENSITIVE_ACTIONS.PAYOUT_SETTLE,
]);

/** Actions a non-admin may self-grant only for a resource they own. */
const OWNER_SCOPED_ACTIONS = new Set([
  SENSITIVE_ACTIONS.WALLET_UPDATE,
  SENSITIVE_ACTIONS.MATERIAL_DELETE,
  SENSITIVE_ACTIONS.MATERIAL_ARCHIVE,
  SENSITIVE_ACTIONS.LEARNER_DATA_EXPORT,
  SENSITIVE_ACTIONS.ACCOUNT_DELETE,
  SENSITIVE_ACTIONS.REFUND_INITIATE,
  SENSITIVE_ACTIONS.DOWNLOAD_ACCESS,
]);

const KNOWN_ACTIONS = new Set(Object.values(SENSITIVE_ACTIONS));

function failure(code, error, status, extra = {}) {
  return {
    ok: false,
    code,
    error,
    status,
    retryable: false,
    supportAction: 'none',
    ...extra,
  };
}

function actorId(actor) {
  if (!actor || typeof actor !== 'object') return null;
  const id = actor.id || actor.userId || actor.userAddress;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

function isAdmin(actor) {
  return actor?.role === 'admin';
}

function hasRecentStepUp(actor, now) {
  const at = actor?.reauthenticatedAt;
  const ts = typeof at === 'number' ? at : at ? Date.parse(at) : NaN;
  return Number.isFinite(ts) && ts <= now + 60_000 && now - ts <= STEP_UP_WINDOW_MS;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
    .join(',')}}`;
}

function publicView(grant) {
  return {
    grantId: grant.grantId,
    grantorId: grant.grantorId,
    granteeId: grant.granteeId,
    action: grant.action,
    target: grant.target,
    constraints: { ...grant.constraints },
    maxUses: grant.maxUses,
    usesCommitted: grant.usesCommitted,
    usesPending: grant.pending.size,
    usesRemaining: Math.max(0, grant.maxUses - grant.usesCommitted - grant.pending.size),
    status: grant.status,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    lifetimeEndsAt: grant.lifetimeEndsAt,
    revokedAt: grant.revokedAt ?? null,
    revokedBy: grant.revokedBy ?? null,
    revokeReason: grant.revokeReason ?? null,
    renewals: grant.renewals,
  };
}

/**
 * Validates requested constraints against grant constraints.
 * Unknown grant constraints are enforced by equality when the request supplies them.
 */
function checkConstraints(grantConstraints, requested) {
  if (!requested || typeof requested !== 'object') return null;
  for (const [key, limit] of Object.entries(grantConstraints)) {
    if (key === 'maxAmount') {
      if (requested.amount === undefined) continue;
      const amount = Number(requested.amount);
      if (!Number.isFinite(amount) || amount < 0 || amount > Number(limit)) {
        return `Requested amount (${requested.amount}) exceeds grant limit`;
      }
      continue;
    }
    if (key === 'currency') {
      if (requested.currency === undefined) continue;
      if (String(requested.currency).toUpperCase() !== String(limit).toUpperCase()) {
        return 'Requested currency does not match grant currency';
      }
      continue;
    }
    if (requested[key] !== undefined && stableStringify(requested[key]) !== stableStringify(limit)) {
      return `Constraint '${key}' does not match grant`;
    }
  }
  return null;
}

/**
 * In-memory grant store. Production deployments can supply any object with
 * the same get/set/delete/values interface (e.g. a Mongo-backed adapter).
 */
export function createCapabilityGrantStore() {
  const grants = new Map();
  return {
    get: (id) => grants.get(id),
    set: (id, grant) => grants.set(id, grant),
    delete: (id) => grants.delete(id),
    values: () => grants.values(),
    size: () => grants.size,
    clear: () => grants.clear(),
  };
}

/**
 * Creates a capability grant service.
 *
 * @param {object} [options]
 * @param {object} [options.store] - Grant store (defaults to in-memory)
 * @param {() => number} [options.now] - Clock, injectable for tests
 * @param {(event: object) => void} [options.onAudit] - Audit sink
 * @param {number} [options.useLeaseMs] - Pending-use lease duration
 * @param {number} [options.maxActiveGrantsPerGrantee] - Abuse guard
 * @param {number} [options.terminalRetentionMs] - How long terminal grants stay visible
 */
export function createCapabilityGrantService({
  store = createCapabilityGrantStore(),
  now = () => Date.now(),
  onAudit = () => {},
  useLeaseMs = DEFAULT_USE_LEASE_MS,
  maxActiveGrantsPerGrantee = 50,
  terminalRetentionMs = DEFAULT_TERMINAL_RETENTION_MS,
} = {}) {
  const idempotencyIndex = new Map(); // `${grantorId}:${key}` -> grantId

  function audit(type, grant, details = {}) {
    try {
      onAudit({
        type,
        at: new Date(now()).toISOString(),
        grantId: grant?.grantId ?? null,
        action: grant?.action ?? null,
        target: grant?.target ?? null,
        grantorId: grant?.grantorId ?? null,
        granteeId: grant?.granteeId ?? null,
        ...details,
      });
    } catch {
      // Audit sinks must never break the authorization path.
    }
  }

  /**
   * Brings a grant's status up to date: lapsed leases are committed (fail
   * closed), expiry and exhaustion are applied.
   */
  function refresh(grant) {
    const t = now();
    for (const [useId, use] of grant.pending) {
      if (use.leaseExpiresAt <= t) {
        grant.pending.delete(useId);
        grant.usesCommitted += 1;
        if (use.operationId) grant.committedOperations.add(use.operationId);
        audit('capability_grant.use_lease_expired', grant, { useId, operationId: use.operationId ?? null });
      }
    }
    if (grant.status === GRANT_STATUS.ACTIVE) {
      if (grant.usesCommitted >= grant.maxUses) {
        grant.status = GRANT_STATUS.EXHAUSTED;
        audit('capability_grant.exhausted', grant);
      } else if (grant.expiresAt <= t) {
        grant.status = GRANT_STATUS.EXPIRED;
        audit('capability_grant.expired', grant);
      }
    }
    return grant;
  }

  function load(grantId) {
    if (!nonEmptyString(grantId)) return null;
    const grant = store.get(grantId);
    return grant ? refresh(grant) : null;
  }

  function statusFailure(grant) {
    switch (grant.status) {
      case GRANT_STATUS.EXPIRED:
        return failure(GRANT_ERROR_CODES.EXPIRED, 'Capability grant has expired', 401, {
          retryable: true,
          supportAction: 'request_new_grant',
          expiredAt: grant.expiresAt,
        });
      case GRANT_STATUS.REVOKED:
        return failure(GRANT_ERROR_CODES.REVOKED, 'Capability grant has been revoked', 401);
      case GRANT_STATUS.EXHAUSTED:
        return failure(GRANT_ERROR_CODES.EXHAUSTED, 'Capability grant has no uses remaining', 403, {
          supportAction: 'request_new_grant',
        });
      default:
        return null;
    }
  }

  function authorizeGrantIssue({ grantor, grantorId, granteeId, action, resourceOwnerId }, t) {
    if (isAdmin(grantor)) {
      if (NO_SELF_GRANT_ACTIONS.has(action) && grantorId === granteeId) {
        return failure(
          GRANT_ERROR_CODES.FORBIDDEN,
          `Action '${action}' cannot be self-granted; a second administrator must issue it`,
          403,
        );
      }
      return null;
    }

    if (ADMIN_ONLY_ACTIONS.has(action)) {
      return failure(GRANT_ERROR_CODES.FORBIDDEN, `Action '${action}' can only be granted by an administrator`, 403);
    }
    if (grantorId !== granteeId) {
      return failure(GRANT_ERROR_CODES.FORBIDDEN, 'Only administrators can grant capabilities to other actors', 403);
    }
    if (action === SENSITIVE_ACTIONS.PAYOUT_REQUEST && grantor.role !== 'creator') {
      return failure(GRANT_ERROR_CODES.FORBIDDEN, 'Only creators can obtain payout capabilities', 403);
    }
    if (OWNER_SCOPED_ACTIONS.has(action)) {
      if (!nonEmptyString(resourceOwnerId) || resourceOwnerId !== grantorId) {
        return failure(
          GRANT_ERROR_CODES.FORBIDDEN,
          'Self-granted capabilities require ownership of the target resource',
          403,
        );
      }
    }
    if (!hasRecentStepUp(grantor, t)) {
      return failure(
        GRANT_ERROR_CODES.STEP_UP_REQUIRED,
        'Recent re-authentication is required before obtaining a sensitive capability',
        401,
        { retryable: true, supportAction: 'reauthenticate' },
      );
    }
    return null;
  }

  function countActiveFor(granteeId) {
    let count = 0;
    for (const grant of store.values()) {
      if (grant.granteeId === granteeId && refresh(grant).status === GRANT_STATUS.ACTIVE) count += 1;
    }
    return count;
  }

  /**
   * Issue a new expiring grant.
   */
  function grant({
    grantor,
    granteeId,
    action,
    target,
    resourceOwnerId,
    constraints = {},
    ttlMs,
    maxUses = DEFAULT_MAX_USES,
    reason,
    idempotencyKey,
  } = {}) {
    const t = now();
    const grantorId = actorId(grantor);
    if (!grantorId) {
      return failure(GRANT_ERROR_CODES.UNAUTHENTICATED, 'Grantor identity is required', 401);
    }
    const resolvedGranteeId = nonEmptyString(granteeId) ? granteeId.trim() : grantorId;
    if (!KNOWN_ACTIONS.has(action)) {
      return failure(GRANT_ERROR_CODES.INVALID_INPUT, `Unknown sensitive action '${action}'`, 400);
    }
    if (!nonEmptyString(target)) {
      return failure(GRANT_ERROR_CODES.INVALID_INPUT, 'Target resource identifier is required', 400);
    }
    if (target.trim() === '*' && !isAdmin(grantor)) {
      return failure(GRANT_ERROR_CODES.FORBIDDEN, 'Only administrators can issue wildcard-target grants', 403);
    }
    if (constraints === null || typeof constraints !== 'object' || Array.isArray(constraints)) {
      return failure(GRANT_ERROR_CODES.INVALID_INPUT, 'Constraints must be an object', 400);
    }
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_USES_LIMIT) {
      return failure(
        GRANT_ERROR_CODES.INVALID_INPUT,
        `maxUses must be an integer between 1 and ${MAX_USES_LIMIT}`,
        400,
      );
    }
    if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
      return failure(GRANT_ERROR_CODES.INVALID_INPUT, 'ttlMs must be a positive number', 400);
    }

    const denied = authorizeGrantIssue(
      { grantor, grantorId, granteeId: resolvedGranteeId, action, resourceOwnerId },
      t,
    );
    if (denied) {
      audit('capability_grant.denied', null, {
        action,
        target: target.trim(),
        grantorId,
        granteeId: resolvedGranteeId,
        code: denied.code,
      });
      return denied;
    }

    const fingerprint = stableStringify({
      granteeId: resolvedGranteeId,
      action,
      target: target.trim(),
      constraints,
      ttlMs: ttlMs ?? null,
      maxUses,
    });

    if (nonEmptyString(idempotencyKey)) {
      const indexKey = `${grantorId}:${idempotencyKey}`;
      const existingId = idempotencyIndex.get(indexKey);
      const existing = existingId ? load(existingId) : null;
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return failure(
            GRANT_ERROR_CODES.IDEMPOTENCY_CONFLICT,
            'Idempotency key was already used with different grant parameters',
            409,
          );
        }
        return { ok: true, replayed: true, grant: publicView(existing) };
      }
    }

    if (countActiveFor(resolvedGranteeId) >= maxActiveGrantsPerGrantee) {
      return failure(
        GRANT_ERROR_CODES.CAPACITY_EXCEEDED,
        'Grantee has too many active capability grants',
        429,
        { retryable: true, supportAction: 'revoke_unused_grants' },
      );
    }

    const requestedTtl = ttlMs ?? ACTION_DEFAULT_TTL_MS[action] ?? DEFAULT_CAPABILITY_TTL_MS;
    const boundedTtl = Math.max(MIN_CAPABILITY_TTL_MS, Math.min(MAX_CAPABILITY_TTL_MS, requestedTtl));

    const record = {
      grantId: randomUUID(),
      grantorId,
      granteeId: resolvedGranteeId,
      action,
      target: target.trim(),
      constraints: JSON.parse(JSON.stringify(constraints)),
      maxUses,
      usesCommitted: 0,
      pending: new Map(), // useId -> { operationId, leaseExpiresAt }
      committedOperations: new Set(),
      status: GRANT_STATUS.ACTIVE,
      createdAt: t,
      expiresAt: t + boundedTtl,
      lifetimeEndsAt: t + MAX_GRANT_LIFETIME_MS,
      renewals: 0,
      reason: typeof reason === 'string' ? reason.slice(0, 280) : null,
      fingerprint,
    };
    store.set(record.grantId, record);
    if (nonEmptyString(idempotencyKey)) {
      idempotencyIndex.set(`${grantorId}:${idempotencyKey}`, record.grantId);
    }
    audit('capability_grant.issued', record, { maxUses, expiresAt: record.expiresAt });
    return { ok: true, replayed: false, grant: publicView(record) };
  }

  function checkScope(grant, { actor, action, target, constraints }) {
    const id = actorId(actor);
    if (!id) return failure(GRANT_ERROR_CODES.UNAUTHENTICATED, 'Actor identity is required', 401);
    if (grant.granteeId !== id) {
      return failure(GRANT_ERROR_CODES.SCOPE_MISMATCH, 'Capability grant was issued to a different actor', 403);
    }
    if (action !== undefined && grant.action !== action) {
      return failure(GRANT_ERROR_CODES.SCOPE_MISMATCH, 'Capability grant does not cover this action', 403);
    }
    if (target !== undefined && grant.target !== '*' && grant.target !== String(target).trim()) {
      return failure(GRANT_ERROR_CODES.SCOPE_MISMATCH, 'Capability grant does not cover this target', 403);
    }
    const violation = checkConstraints(grant.constraints, constraints);
    if (violation) return failure(GRANT_ERROR_CODES.CONSTRAINT_VIOLATION, violation, 403);
    return null;
  }

  /**
   * Check a grant without consuming a use.
   */
  function check(grantId, request = {}) {
    const grant = load(grantId);
    if (!grant) return failure(GRANT_ERROR_CODES.NOT_FOUND, 'Capability grant not found', 404);
    const scope = checkScope(grant, request);
    if (scope) return scope;
    const status = statusFailure(grant);
    if (status) return status;
    const view = publicView(grant);
    if (view.usesRemaining <= 0) {
      return failure(GRANT_ERROR_CODES.OPERATION_IN_PROGRESS, 'All remaining uses are reserved by in-flight operations', 409, {
        retryable: true,
        supportAction: 'retry_later',
      });
    }
    return { ok: true, grant: view, remainingTtlMs: Math.max(0, grant.expiresAt - now()) };
  }

  /**
   * Reserve one use of a grant before running the guarded action.
   * Supplying the same `operationId` on retry returns the existing
   * reservation (or reports it as already committed) instead of
   * consuming another use.
   */
  function beginUse(grantId, { actor, action, target, constraints, operationId } = {}) {
    const grant = load(grantId);
    if (!grant) return failure(GRANT_ERROR_CODES.NOT_FOUND, 'Capability grant not found', 404);
    const scope = checkScope(grant, { actor, action, target, constraints });
    if (scope) {
      audit('capability_grant.use_denied', grant, { actorId: actorId(actor), code: scope.code });
      return scope;
    }

    if (nonEmptyString(operationId)) {
      if (grant.committedOperations.has(operationId)) {
        return { ok: true, duplicate: true, grantId, operationId };
      }
      for (const [useId, use] of grant.pending) {
        if (use.operationId === operationId) {
          return failure(
            GRANT_ERROR_CODES.OPERATION_IN_PROGRESS,
            'This operation is already in progress under the grant',
            409,
            { retryable: true, supportAction: 'retry_later', useId },
          );
        }
      }
    }

    const status = statusFailure(grant);
    if (status) {
      audit('capability_grant.use_denied', grant, { actorId: actorId(actor), code: status.code });
      return status;
    }
    if (grant.usesCommitted + grant.pending.size >= grant.maxUses) {
      return failure(GRANT_ERROR_CODES.OPERATION_IN_PROGRESS, 'All remaining uses are reserved by in-flight operations', 409, {
        retryable: true,
        supportAction: 'retry_later',
      });
    }

    const useId = randomUUID();
    const leaseExpiresAt = now() + useLeaseMs;
    grant.pending.set(useId, { operationId: nonEmptyString(operationId) ? operationId : null, leaseExpiresAt });
    audit('capability_grant.use_reserved', grant, { useId, operationId: operationId ?? null });
    return { ok: true, duplicate: false, grantId, useId, leaseExpiresAt };
  }

  /**
   * Record that the guarded action succeeded. Commit is allowed even if the
   * grant expired or was revoked after the reservation: the action already
   * happened and the ledger must reflect it.
   */
  function commitUse(grantId, useId) {
    const grant = store.get(grantId);
    if (!grant) return failure(GRANT_ERROR_CODES.NOT_FOUND, 'Capability grant not found', 404);
    const use = grant.pending.get(useId);
    if (!use) {
      refresh(grant);
      return failure(GRANT_ERROR_CODES.USE_NOT_FOUND, 'Reservation not found or already settled', 409);
    }
    grant.pending.delete(useId);
    grant.usesCommitted += 1;
    if (use.operationId) grant.committedOperations.add(use.operationId);
    audit('capability_grant.use_committed', grant, { useId, operationId: use.operationId });
    refresh(grant);
    return { ok: true, grant: publicView(grant) };
  }

  /**
   * Roll back a reservation because the guarded action failed. The use is
   * returned to the grant so the caller can retry while it is still valid.
   */
  function releaseUse(grantId, useId, { reason = 'action_failed' } = {}) {
    const grant = store.get(grantId);
    if (!grant) return failure(GRANT_ERROR_CODES.NOT_FOUND, 'Capability grant not found', 404);
    const use = grant.pending.get(useId);
    if (!use) {
      refresh(grant);
      return failure(GRANT_ERROR_CODES.USE_NOT_FOUND, 'Reservation not found or already settled', 409);
    }
    grant.pending.delete(useId);
    audit('capability_grant.use_released', grant, { useId, operationId: use.operationId, reason });
    refresh(grant);
    return { ok: true, grant: publicView(grant) };
  }

  /**
   * Run `fn` under a grant: reserve, execute, then commit on success or
   * release on failure. Errors thrown by `fn` are re-thrown after rollback.
   */
  async function withGrant(grantId, request, fn) {
    const reservation = beginUse(grantId, request);
    if (!reservation.ok) return reservation;
    if (reservation.duplicate) return { ok: true, duplicate: true, result: undefined };
    let result;
    try {
      result = await fn({ grantId, useId: reservation.useId });
    } catch (error) {
      releaseUse(grantId, reservation.useId, { reason: 'action_failed' });
      throw error;
    }
    const committed = commitUse(grantId, reservation.useId);
    if (!committed.ok) return committed;
    return { ok: true, duplicate: false, result, grant: committed.grant };
  }

  function canManage(actor, grant) {
    const id = actorId(actor);
    return Boolean(id) && (isAdmin(actor) || id === grant.grantorId || id === grant.granteeId);
  }

  /**
   * Revoke a grant. Grantor, grantee or any admin may revoke. Idempotent.
   */
  function revoke(grantId, { actor, reason = 'revoked' } = {}) {
    const grant = load(grantId);
    if (!grant) return failure(GRANT_ERROR_CODES.NOT_FOUND, 'Capability grant not found', 404);
    if (!canManage(actor, grant)) {
      return failure(GRANT_ERROR_CODES.FORBIDDEN, 'Not permitted to revoke this capability grant', 403);
    }
    if (grant.status === GRANT_STATUS.REVOKED) {
      return { ok: true, alreadyRevoked: true, grant: publicView(grant) };
    }
    const previousStatus = grant.status;
    grant.status = GRANT_STATUS.REVOKED;
    grant.revokedAt = now();
    grant.revokedBy = actorId(actor);
    grant.revokeReason = String(reason).slice(0, 280);
    audit('capability_grant.revoked', grant, { revokedBy: grant.revokedBy, reason: grant.revokeReason, previousStatus });
    return { ok: true, alreadyRevoked: false, grant: publicView(grant) };
  }

  /**
   * Revoke every active grant held by a grantee. Intended to be called from
   * session revocation, suspension, or role-downgrade flows.
   */
  function revokeAllForGrantee(granteeId, { reason = 'grantee_revoked', revokedBy = 'system' } = {}) {
    if (!nonEmptyString(granteeId)) {
      return failure(GRANT_ERROR_CODES.INVALID_INPUT, 'granteeId is required', 400);
    }
    const revokedIds = [];
    for (const grant of store.values()) {
      if (grant.granteeId !== granteeId) continue;
      refresh(grant);
      if (grant.status !== GRANT_STATUS.ACTIVE) continue;
      grant.status = GRANT_STATUS.REVOKED;
      grant.revokedAt = now();
      grant.revokedBy = revokedBy;
      grant.revokeReason = String(reason).slice(0, 280);
      revokedIds.push(grant.grantId);
      audit('capability_grant.revoked', grant, { revokedBy, reason: grant.revokeReason, bulk: true });
    }
    return { ok: true, revokedCount: revokedIds.length, revokedIds };
  }

  /**
   * Extend an active grant's expiry. Expired, revoked or exhausted grants
   * cannot be renewed; the extension is capped at the absolute lifetime.
   */
  function renew(grantId, { actor, ttlMs } = {}) {
    const grant = load(grantId);
    if (!grant) return failure(GRANT_ERROR_CODES.NOT_FOUND, 'Capability grant not found', 404);
    const id = actorId(actor);
    if (!id) return failure(GRANT_ERROR_CODES.UNAUTHENTICATED, 'Actor identity is required', 401);
    if (!isAdmin(actor) && id !== grant.grantorId) {
      return failure(GRANT_ERROR_CODES.FORBIDDEN, 'Only the grantor or an administrator may renew a grant', 403);
    }
    const t = now();
    if (!isAdmin(actor) && !hasRecentStepUp(actor, t)) {
      return failure(
        GRANT_ERROR_CODES.STEP_UP_REQUIRED,
        'Recent re-authentication is required to renew a sensitive capability',
        401,
        { retryable: true, supportAction: 'reauthenticate' },
      );
    }
    const status = statusFailure(grant);
    if (status) return status;
    if (grant.expiresAt >= grant.lifetimeEndsAt) {
      return failure(GRANT_ERROR_CODES.LIFETIME_EXCEEDED, 'Grant has reached its maximum lifetime', 403, {
        supportAction: 'request_new_grant',
      });
    }
    const requested = ttlMs ?? ACTION_DEFAULT_TTL_MS[grant.action] ?? DEFAULT_CAPABILITY_TTL_MS;
    if (!Number.isFinite(requested) || requested <= 0) {
      return failure(GRANT_ERROR_CODES.INVALID_INPUT, 'ttlMs must be a positive number', 400);
    }
    const bounded = Math.max(MIN_CAPABILITY_TTL_MS, Math.min(MAX_CAPABILITY_TTL_MS, requested));
    const previousExpiresAt = grant.expiresAt;
    grant.expiresAt = Math.min(grant.lifetimeEndsAt, Math.max(grant.expiresAt, t + bounded));
    grant.renewals += 1;
    audit('capability_grant.renewed', grant, { renewedBy: id, previousExpiresAt, expiresAt: grant.expiresAt });
    return { ok: true, grant: publicView(grant), capped: grant.expiresAt === grant.lifetimeEndsAt };
  }

  function get(grantId) {
    const grant = load(grantId);
    return grant ? publicView(grant) : null;
  }

  function listForGrantee(granteeId, { includeInactive = false } = {}) {
    const result = [];
    for (const grant of store.values()) {
      if (grant.granteeId !== granteeId) continue;
      refresh(grant);
      if (!includeInactive && grant.status !== GRANT_STATUS.ACTIVE) continue;
      result.push(publicView(grant));
    }
    return result.sort((a, b) => a.createdAt - b.createdAt || a.grantId.localeCompare(b.grantId));
  }

  /**
   * Apply expiry to every grant and prune terminal grants older than the
   * retention window. Safe to run on a schedule.
   */
  function sweep() {
    const t = now();
    let expired = 0;
    let pruned = 0;
    for (const grant of [...store.values()]) {
      const before = grant.status;
      refresh(grant);
      if (before === GRANT_STATUS.ACTIVE && grant.status === GRANT_STATUS.EXPIRED) expired += 1;
      if (grant.status === GRANT_STATUS.ACTIVE || grant.pending.size > 0) continue;
      const endedAt = grant.revokedAt ?? grant.expiresAt;
      if (t - endedAt >= terminalRetentionMs) {
        store.delete(grant.grantId);
        pruned += 1;
      }
    }
    for (const [key, grantId] of idempotencyIndex) {
      if (!store.get(grantId)) idempotencyIndex.delete(key);
    }
    return { expired, pruned, remaining: store.size?.() ?? null };
  }

  return {
    grant,
    check,
    beginUse,
    commitUse,
    releaseUse,
    withGrant,
    revoke,
    revokeAllForGrantee,
    renew,
    get,
    listForGrantee,
    sweep,
  };
}

/**
 * Format a failed grant result as an API error body, matching
 * `formatCapabilityError` in sensitiveCapabilityToken.js.
 */
export function formatCapabilityGrantError(result, timestamp = new Date().toISOString()) {
  return {
    error: {
      code: result?.code || GRANT_ERROR_CODES.FORBIDDEN,
      message: result?.error || 'Capability grant authorization failed',
      retryable: Boolean(result?.retryable),
      supportAction: result?.supportAction || 'none',
      status: result?.status || 403,
      timestamp,
    },
  };
}
