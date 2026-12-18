/**
 * Deterministic Conflict Resolver for Multi-Client Edits
 *
 * Provides three-way merge resolution, field-level conflict policies,
 * deterministic tie-breaking, array/tag set unions, numeric delta preservation,
 * and role-based field authorization for concurrent edits.
 *
 * Acceptance Criteria Covered:
 *   - Normal Path: Orthogonal multi-client edits, identical edits, array tag unions,
 *     and numeric delta merging without data loss.
 *   - Failure Path: Conflicting critical fields, invalid state transitions (resurrecting
 *     deleted/suspended records), and structured 409 Conflict envelopes.
 *   - Retry Path: Concurrency conflict recovery with full diff descriptors,
 *     client resolution strategies, and idempotent CAS retries.
 *   - Authorization Path: Role-based field editing permissions, tenant isolation,
 *     and prevention of privilege escalation through merge payloads.
 */

import { effectiveVersion, buildVersionFilter, VERSIONED_WRITE } from './versionedWrite.js';

export const CONFLICT_RESOLUTION_STRATEGY = Object.freeze({
  THREE_WAY_AUTO: 'three_way_auto',
  LAST_WRITE_WINS: 'last_write_wins',
  CLIENT_WINS: 'client_wins',
  SERVER_WINS: 'server_wins',
  MANUAL_REQUIRED: 'manual_required',
});

export const CONFLICT_STATUS = Object.freeze({
  CLEAN_WRITE: 'clean_write',
  AUTO_MERGED: 'auto_merged',
  CONFLICT_REQUIRES_ACTION: 'conflict_requires_action',
  UNAUTHORIZED: 'unauthorized',
  NOT_FOUND: 'not_found',
  INVALID_TRANSITION: 'invalid_transition',
});

// Fields that cannot be automatically merged across concurrent writers in strict mode
export const CRITICAL_CONFLICT_FIELDS = Object.freeze([
  'license',
  'userAddress',
  'ownerAddress',
  'visibility',
  'storageKey',
  'fileUrl',
  'legalTombstone',
]);

// Fields that are system-managed and immutable by client edits
export const IMMUTABLE_SYSTEM_FIELDS = Object.freeze([
  '_id',
  'createdAt',
  'chainContractId',
  'chainLedger',
  'chainTxHash',
]);

// Fields restricted to operator/admin roles
export const PRIVILEGED_FIELDS = Object.freeze([
  'moderationStatus',
  'quarantineStatus',
  'creatorSuspended',
  'legalTombstone',
  'legalRemovedAt',
  'internalReviewFlags',
]);

// O(1) lookup sets to guarantee O(F) field diffing and conflict resolution
const CRITICAL_CONFLICT_FIELD_SET = new Set(CRITICAL_CONFLICT_FIELDS);
const IMMUTABLE_SYSTEM_FIELD_SET = new Set(IMMUTABLE_SYSTEM_FIELDS);
const PRIVILEGED_FIELD_SET = new Set(PRIVILEGED_FIELDS);
const NUMERIC_COUNTER_FIELD_SET = new Set(['likes', 'viewsCount', 'feedbackCount']);
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_EQUALITY_DEPTH = 16;
const MAX_APPLIED_EDIT_IDS = 50;

/**
 * Strips immutable system/Stellar provenance fields and prototype-pollution keys
 * before persisting client-supplied edits (O(F) time, O(F) space).
 */
export function sanitizeClientEditPayload(payload = {}) {
  const clean = {};
  if (!payload || typeof payload !== 'object') return clean;
  for (const key of Object.keys(payload)) {
    if (
      FORBIDDEN_PROTO_KEYS.has(key) ||
      IMMUTABLE_SYSTEM_FIELD_SET.has(key) ||
      key === 'version' ||
      key === '_appliedEditIds'
    ) {
      continue;
    }
    clean[key] = payload[key];
  }
  return clean;
}

/**
 * Canonical deterministic key for deduplicating primitive and plain-object array items.
 */
function canonicalItemKey(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    return `Date:${value.toISOString()}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalItemKey).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalItemKey(value[k])}`).join(',')}}`;
}

/**
 * Deep equality helper for primitive values, dates, arrays, and plain objects.
 * Guarded by MAX_EQUALITY_DEPTH to prevent stack overflow on pathological inputs.
 */
export function valuesAreEqual(a, b, depth = 0) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return a === b;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (depth >= MAX_EQUALITY_DEPTH) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((val, idx) => valuesAreEqual(val, b[idx], depth + 1));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) => Object.prototype.hasOwnProperty.call(b, k) && valuesAreEqual(a[k], b[k], depth + 1)
    );
  }
  return false;
}

/**
 * Computes a shallow/field-level diff between a base document and a target document.
 * Returns maps of added, modified, and deleted fields in O(F) time and space.
 */
export function diffDocuments(base = {}, target = {}) {
  const added = {};
  const modified = {};
  const deleted = [];

  const baseKeys = new Set(Object.keys(base));
  const targetKeys = new Set(Object.keys(target));

  for (const key of targetKeys) {
    if (
      FORBIDDEN_PROTO_KEYS.has(key) ||
      IMMUTABLE_SYSTEM_FIELD_SET.has(key) ||
      key === 'version' ||
      key === '_appliedEditIds'
    ) {
      continue;
    }
    if (!baseKeys.has(key)) {
      added[key] = target[key];
    } else if (!valuesAreEqual(base[key], target[key])) {
      modified[key] = { from: base[key], to: target[key] };
    }
  }

  for (const key of baseKeys) {
    if (
      FORBIDDEN_PROTO_KEYS.has(key) ||
      IMMUTABLE_SYSTEM_FIELD_SET.has(key) ||
      key === 'version' ||
      key === '_appliedEditIds'
    ) {
      continue;
    }
    if (!targetKeys.has(key) && base[key] !== undefined) {
      deleted.push(key);
    }
  }

  return { added, modified, deleted };
}

/**
 * Validates that an actor has permission to modify the specified fields.
 */
export function validateFieldAuthorization({
  actor = {},
  resourceOwnerId,
  fieldsToUpdate = [],
} = {}) {
  const role = actor.role || 'learner';
  const actorId = actor.id || actor.userAddress || actor.sub;

  if (role === 'learner') {
    return {
      authorized: false,
      error: 'Learner role is not authorized to edit catalog materials',
      unauthorizedFields: fieldsToUpdate,
    };
  }

  // Creator can only edit materials they own
  if (role === 'creator') {
    if (resourceOwnerId && resourceOwnerId !== actorId) {
      return {
        authorized: false,
        error: 'Creator cannot edit materials owned by another creator',
        unauthorizedFields: fieldsToUpdate,
      };
    }

    // Creator cannot edit or delete privileged admin fields (O(U) via Set)
    const privilegedViolations = fieldsToUpdate.filter((f) => PRIVILEGED_FIELD_SET.has(f));
    if (privilegedViolations.length > 0) {
      return {
        authorized: false,
        error: `Creator role cannot modify privileged fields: ${privilegedViolations.join(', ')}`,
        unauthorizedFields: privilegedViolations,
      };
    }
  }

  return { authorized: true };
}

/**
 * Three-way array set merge (OR-set delta):
 * Preserves elements added on server or client while honoring explicit removals
 * from base in O(|B| + |S| + |C|) time and space.
 */
function mergeArrayUnion(baseArr = [], serverArr = [], clientArr = []) {
  const baseKeys = new Set((baseArr || []).map(canonicalItemKey));
  const clientKeys = new Set((clientArr || []).map(canonicalItemKey));

  // Elements explicitly removed by client (present in base, absent in client)
  const clientRemoved = new Set();
  for (const key of baseKeys) {
    if (!clientKeys.has(key)) {
      clientRemoved.add(key);
    }
  }

  const result = [];
  const resultSet = new Set();

  for (const item of serverArr || []) {
    const key = canonicalItemKey(item);
    if (clientRemoved.has(key)) continue;
    if (!resultSet.has(key)) {
      result.push(item);
      resultSet.add(key);
    }
  }

  for (const item of clientArr || []) {
    const key = canonicalItemKey(item);
    if (!resultSet.has(key)) {
      result.push(item);
      resultSet.add(key);
    }
  }

  return result;
}

/**
 * Merges numeric counter fields using relative delta arithmetic:
 * Result = ServerValue + (ClientValue - BaseValue)
 */
function mergeNumericDelta(baseVal = 0, serverVal = 0, clientVal = 0) {
  const delta = (Number(clientVal) || 0) - (Number(baseVal) || 0);
  return (Number(serverVal) || 0) + delta;
}

/**
 * Resolves a field-level conflict between client and server using deterministic rules.
 */
function resolveFieldConflict({
  field,
  baseVal,
  serverVal,
  clientVal,
  clientMeta = {},
  serverMeta = {},
  strict = false,
  strategy = CONFLICT_RESOLUTION_STRATEGY.THREE_WAY_AUTO,
  manualResolutions = null,
}) {
  // 0. Explicit manual resolution supplied on retry
  if (manualResolutions && Object.prototype.hasOwnProperty.call(manualResolutions, field)) {
    return {
      resolved: true,
      winner: 'manual',
      value: manualResolutions[field],
      strategy: 'manual_resolution',
    };
  }

  // 1. Identical edits: both changed to same value
  if (valuesAreEqual(serverVal, clientVal)) {
    return {
      resolved: true,
      winner: 'identical',
      value: clientVal,
      strategy: 'idempotent_identical',
    };
  }

  // 1b. Explicit policy overrides (MANUAL_REQUIRED / CLIENT_WINS / SERVER_WINS)
  if (strategy === CONFLICT_RESOLUTION_STRATEGY.MANUAL_REQUIRED) {
    return {
      resolved: false,
      winner: 'none',
      value: serverVal,
      strategy: 'manual_required',
      reason: `Field '${field}' conflict requires explicit manual resolution under MANUAL_REQUIRED policy`,
    };
  }

  if (strategy === CONFLICT_RESOLUTION_STRATEGY.SERVER_WINS) {
    return {
      resolved: true,
      winner: 'server',
      value: serverVal,
      strategy: 'server_wins',
    };
  }

  if (strategy === CONFLICT_RESOLUTION_STRATEGY.CLIENT_WINS) {
    if (strict && CRITICAL_CONFLICT_FIELD_SET.has(field)) {
      return {
        resolved: false,
        winner: 'none',
        value: serverVal,
        strategy: 'manual_required',
        reason: `Field '${field}' is critical and conflicting edits require manual resolution`,
      };
    }
    return {
      resolved: true,
      winner: 'client',
      value: clientVal,
      strategy: 'client_wins',
    };
  }

  // 2. Strict mode check for critical fields (O(1) Set lookup)
  if (strict && CRITICAL_CONFLICT_FIELD_SET.has(field)) {
    return {
      resolved: false,
      winner: 'none',
      value: serverVal,
      strategy: 'manual_required',
      reason: `Field '${field}' is critical and conflicting edits require manual resolution`,
    };
  }

  // 3. Array union (tags, categories, learningOutcomes) — skipped in pure LWW mode
  if (strategy !== CONFLICT_RESOLUTION_STRATEGY.LAST_WRITE_WINS && Array.isArray(serverVal) && Array.isArray(clientVal)) {
    return {
      resolved: true,
      winner: 'union',
      value: mergeArrayUnion(baseVal, serverVal, clientVal),
      strategy: 'array_set_union',
    };
  }

  // 4. Numeric counters (likes, viewsCount, feedbackCount) — O(1) Set lookup
  if (
    strategy !== CONFLICT_RESOLUTION_STRATEGY.LAST_WRITE_WINS &&
    typeof serverVal === 'number' &&
    typeof clientVal === 'number' &&
    NUMERIC_COUNTER_FIELD_SET.has(field)
  ) {
    return {
      resolved: true,
      winner: 'delta',
      value: mergeNumericDelta(baseVal, serverVal, clientVal),
      strategy: 'numeric_relative_delta',
    };
  }

  // 5. Deterministic Last-Write-Wins with Actor Lexicographical Tie-Breaker
  const clientTime = Number(clientMeta.timestamp) || 0;
  const serverTime = Number(serverMeta.timestamp) || 0;

  if (clientTime > serverTime) {
    return {
      resolved: true,
      winner: 'client',
      value: clientVal,
      strategy: 'lww_timestamp',
    };
  }

  if (serverTime > clientTime) {
    return {
      resolved: true,
      winner: 'server',
      value: serverVal,
      strategy: 'lww_timestamp',
    };
  }

  // Deterministic tie-breaker: Compare actor IDs lexicographically
  const clientActor = String(clientMeta.actor || '');
  const serverActor = String(serverMeta.actor || '');

  if (clientActor >= serverActor) {
    return {
      resolved: true,
      winner: 'client',
      value: clientVal,
      strategy: 'lww_actor_tiebreak',
    };
  }

  return {
    resolved: true,
    winner: 'server',
    value: serverVal,
    strategy: 'lww_actor_tiebreak',
  };
}

/**
 * Performs a deterministic 3-way merge between base, server, and client document snapshots.
 *
 * @param {object} params
 * @param {object} params.base - Common ancestor document state (V_base)
 * @param {object} params.server - Current database document state (V_current)
 * @param {object} params.client - Proposed client document state
 * @param {object} [params.clientMeta={}] - Client metadata (actor, timestamp)
 * @param {object} [params.serverMeta={}] - Server metadata (actor, timestamp)
 * @param {boolean} [params.strict=false] - Whether critical field conflicts require manual intervention
 * @returns {object} Resolution outcome
 */
export function resolveConflictThreeWay({
  base = {},
  server = {},
  client = {},
  clientMeta = {},
  serverMeta = {},
  strict = false,
  strategy = CONFLICT_RESOLUTION_STRATEGY.THREE_WAY_AUTO,
  manualResolutions = null,
} = {}) {
  // Invariant: Cannot resurrect soft-deleted or tombstoned records via edit merge
  if ((server.isDeleted === true && client.isDeleted !== true) || (server.legalTombstone === true && client.legalTombstone !== true)) {
    return {
      status: CONFLICT_STATUS.INVALID_TRANSITION,
      canAutoMerge: false,
      error: 'Cannot merge edits into a deleted or tombstoned material',
      unresolvedConflicts: [
        {
          field: server.legalTombstone === true ? 'legalTombstone' : 'isDeleted',
          reason: 'document_deleted_on_server',
        },
      ],
    };
  }

  const clientDiff = diffDocuments(base, client);
  const serverDiff = diffDocuments(base, server);

  // Convert deleted lists to Sets once for O(1) lookup -> O(F) total merge time
  const clientDeletedSet = new Set(clientDiff.deleted);
  const serverDeletedSet = new Set(serverDiff.deleted);

  const merged = { ...server };
  const cleanFields = [];
  const resolvedFields = {};
  const unresolvedConflicts = [];

  const allTouchedFields = new Set([
    ...Object.keys(clientDiff.added),
    ...Object.keys(clientDiff.modified),
    ...clientDiff.deleted,
    ...Object.keys(serverDiff.added),
    ...Object.keys(serverDiff.modified),
    ...serverDiff.deleted,
  ]);

  for (const field of allTouchedFields) {
    const inClientMod = field in clientDiff.modified;
    const inClientAdd = field in clientDiff.added;
    const inClientDel = clientDeletedSet.has(field);

    const inServerMod = field in serverDiff.modified;
    const inServerAdd = field in serverDiff.added;
    const inServerDel = serverDeletedSet.has(field);

    const clientChanged = inClientMod || inClientAdd || inClientDel;
    const serverChanged = inServerMod || inServerAdd || inServerDel;

    // Case 1: Changed ONLY by client (orthogonal clean edit)
    if (clientChanged && !serverChanged) {
      if (inClientDel) {
        delete merged[field];
      } else {
        merged[field] = client[field];
      }
      cleanFields.push(field);
      continue;
    }

    // Case 2: Changed ONLY by server (clean server retention)
    if (serverChanged && !clientChanged) {
      cleanFields.push(field);
      continue;
    }

    // Case 3: Both changed the same field (conflict)
    const baseVal = base[field];
    const serverVal = server[field];
    const clientVal = client[field];

    const resolution = resolveFieldConflict({
      field,
      baseVal,
      serverVal,
      clientVal,
      clientMeta,
      serverMeta,
      strict,
      strategy,
      manualResolutions,
    });

    if (resolution.resolved) {
      if (resolution.value === undefined) {
        delete merged[field];
      } else {
        merged[field] = resolution.value;
      }
      resolvedFields[field] = resolution;
    } else {
      unresolvedConflicts.push({
        field,
        baseValue: baseVal,
        serverValue: serverVal,
        clientValue: clientVal,
        reason: resolution.reason,
      });
    }
  }

  const clientHasChanges = Object.keys(clientDiff.added).length > 0 || Object.keys(clientDiff.modified).length > 0 || clientDiff.deleted.length > 0;
  const serverHasChanges = Object.keys(serverDiff.added).length > 0 || Object.keys(serverDiff.modified).length > 0 || serverDiff.deleted.length > 0;
  const isMerged = (clientHasChanges && serverHasChanges) || Object.keys(resolvedFields).length > 0;

  const canAutoMerge = unresolvedConflicts.length === 0;
  const currentVersion = effectiveVersion(server);
  const newVersion = currentVersion + 1;
  merged.version = newVersion;
  merged.updatedAt = new Date().toISOString();

  return {
    status: canAutoMerge
      ? (isMerged ? CONFLICT_STATUS.AUTO_MERGED : CONFLICT_STATUS.CLEAN_WRITE)
      : CONFLICT_STATUS.CONFLICT_REQUIRES_ACTION,
    canAutoMerge,
    mergedDocument: merged,
    cleanFields,
    resolvedFields,
    unresolvedConflicts,
    baseVersion: effectiveVersion(base),
    serverVersion: currentVersion,
    newVersion,
  };
}

/**
 * Builds an audit revision log entry for a resolved conflict.
 */
export function buildConflictAuditRecord({
  materialId,
  actor,
  baseVersion,
  serverVersion,
  newVersion,
  status,
  resolvedFields = {},
  unresolvedConflicts = [],
  timestamp = new Date().toISOString(),
}) {
  return {
    materialId: String(materialId),
    actor: String(actor || 'system'),
    baseVersion,
    serverVersion,
    newVersion,
    status,
    resolvedFields: Object.entries(resolvedFields).map(([field, res]) => ({
      field,
      strategy: res.strategy,
      winner: res.winner,
    })),
    unresolvedCount: unresolvedConflicts.length,
    timestamp,
  };
}

/**
 * Builds a deterministic rollback patch to revert a merged revision back to
 * the pre-merge server snapshot in O(F) time and space.
 */
export function buildConflictRollbackPatch(beforeDoc = {}, afterDoc = {}) {
  const diff = diffDocuments(beforeDoc, afterDoc);
  const restoreSet = {};
  const unsetFields = [];

  for (const [field, change] of Object.entries(diff.modified)) {
    restoreSet[field] = change.from;
  }
  for (const field of diff.deleted) {
    restoreSet[field] = beforeDoc[field];
  }
  for (const field of Object.keys(diff.added)) {
    unsetFields.push(field);
  }

  return {
    fromVersion: effectiveVersion(afterDoc),
    targetVersion: effectiveVersion(beforeDoc),
    restoreSet,
    unsetFields,
  };
}

/**
 * Executes an update with automatic deterministic conflict resolution.
 * If a version conflict occurs, it reads the current server state,
 * re-validates authorization, runs 3-way resolution, and attempts an atomic CAS
 * with the merged document.
 *
 * @param {object} collection - MongoDB collection
 * @param {object} args
 * @param {string} args.id - Material ID
 * @param {number} args.baseVersion - Base version the client edited
 * @param {object} args.clientDoc - Client's updated document payload
 * @param {object} [args.actor={}] - Requesting actor { id, role }
 * @param {object} [args.baseDoc] - Optional cached base document snapshot
 * @param {boolean} [args.strict=false] - Whether critical fields require manual resolution
 * @param {string} [args.strategy] - Conflict resolution strategy (defaults to THREE_WAY_AUTO)
 * @param {object} [args.manualResolutions] - Per-field manual conflict resolutions for retries
 * @param {string} [args.idempotencyKey] - Deduplication key preventing duplicate delta application on retry
 * @param {number} [args.maxResolutionRetries=3] - Maximum retry attempts on racing updates
 * @returns {Promise<object>}
 */
export async function updateWithConflictResolution(collection, {
  id,
  baseVersion,
  clientDoc,
  actor = {},
  baseDoc = null,
  strict = false,
  strategy = CONFLICT_RESOLUTION_STRATEGY.THREE_WAY_AUTO,
  manualResolutions = null,
  idempotencyKey = null,
  maxResolutionRetries = 3,
  now = Date.now(),
}) {
  let attempt = 0;
  let currentExpectedVersion = baseVersion;
  let currentBase = baseDoc;

  // Initial read of base if not provided
  if (!currentBase) {
    currentBase = await collection.findOne({ _id: id });
    if (!currentBase) {
      return { status: CONFLICT_STATUS.NOT_FOUND };
    }
  }

  // Idempotent replay check when the initial base already recorded this edit key
  if (idempotencyKey && Array.isArray(currentBase._appliedEditIds) && currentBase._appliedEditIds.includes(idempotencyKey)) {
    return {
      status: CONFLICT_STATUS.CLEAN_WRITE,
      doc: currentBase,
      version: effectiveVersion(currentBase),
      attempts: 0,
      idempotentReplay: true,
    };
  }

  // Pre-authorization check: includes added, modified, deleted, AND manualResolutions fields
  const clientDiff = diffDocuments(currentBase, clientDoc);
  const fieldsToChange = [
    ...Object.keys(clientDiff.added),
    ...Object.keys(clientDiff.modified),
    ...clientDiff.deleted,
    ...(manualResolutions ? Object.keys(manualResolutions) : []),
  ];
  const authCheck = validateFieldAuthorization({
    actor,
    resourceOwnerId: currentBase.userAddress || currentBase.author,
    fieldsToUpdate: fieldsToChange,
  });

  if (!authCheck.authorized) {
    return {
      status: CONFLICT_STATUS.UNAUTHORIZED,
      error: authCheck.error,
      unauthorizedFields: authCheck.unauthorizedFields,
    };
  }

  let candidateDoc = sanitizeClientEditPayload(clientDoc);
  let lastResolution = null;
  let preMergeSnapshot = currentBase;

  while (attempt < maxResolutionRetries) {
    attempt += 1;

    const appliedEditIds = idempotencyKey
      ? [...(Array.isArray(preMergeSnapshot._appliedEditIds) ? preMergeSnapshot._appliedEditIds : []), idempotencyKey].slice(-MAX_APPLIED_EDIT_IDS)
      : undefined;

    const setPayload = {
      ...candidateDoc,
      version: currentExpectedVersion + 1,
      updatedAt: new Date(now),
      ...(appliedEditIds ? { _appliedEditIds: appliedEditIds } : {}),
    };

    // 1. Try atomic update at currentExpectedVersion
    const result = await collection.findOneAndUpdate(
      buildVersionFilter(id, currentExpectedVersion),
      { $set: setPayload },
      { returnDocument: 'after' }
    );

    const updated = result?.value || result;
    if (updated) {
      return {
        status: attempt === 1 ? CONFLICT_STATUS.CLEAN_WRITE : CONFLICT_STATUS.AUTO_MERGED,
        doc: updated,
        version: currentExpectedVersion + 1,
        attempts: attempt,
        ...(lastResolution
          ? {
              resolvedFields: lastResolution.resolvedFields,
              rollbackPatch: buildConflictRollbackPatch(preMergeSnapshot, updated),
            }
          : {}),
      };
    }

    // 2. Conflict occurred. Fetch fresh server document
    const freshServer = await collection.findOne({ _id: id });
    if (!freshServer) {
      return { status: CONFLICT_STATUS.NOT_FOUND };
    }

    // Idempotent replay check against fresh server (prevents delta double-application on network retry)
    if (idempotencyKey && Array.isArray(freshServer._appliedEditIds) && freshServer._appliedEditIds.includes(idempotencyKey)) {
      return {
        status: CONFLICT_STATUS.CLEAN_WRITE,
        doc: freshServer,
        version: effectiveVersion(freshServer),
        attempts: attempt,
        idempotentReplay: true,
      };
    }

    // Re-validate authorization against freshServer (guards against mid-race ownership transfer or privilege changes)
    const freshAuthCheck = validateFieldAuthorization({
      actor,
      resourceOwnerId: freshServer.userAddress || freshServer.author,
      fieldsToUpdate: fieldsToChange,
    });
    if (!freshAuthCheck.authorized) {
      return {
        status: CONFLICT_STATUS.UNAUTHORIZED,
        error: freshAuthCheck.error,
        unauthorizedFields: freshAuthCheck.unauthorizedFields,
      };
    }

    // 3. Resolve conflict 3-way
    const resolution = resolveConflictThreeWay({
      base: currentBase,
      server: freshServer,
      client: clientDoc,
      clientMeta: { actor: actor.id || actor.userAddress, timestamp: now },
      serverMeta: { actor: freshServer.lastModifiedBy || 'server', timestamp: new Date(freshServer.updatedAt || 0).getTime() },
      strict,
      strategy,
      manualResolutions,
    });

    if (!resolution.canAutoMerge) {
      return {
        status: resolution.status || CONFLICT_STATUS.CONFLICT_REQUIRES_ACTION,
        currentVersion: resolution.serverVersion,
        expectedVersion: currentExpectedVersion,
        unresolvedConflicts: resolution.unresolvedConflicts,
        retryable: resolution.status !== CONFLICT_STATUS.INVALID_TRANSITION,
        diff: {
          base: currentBase,
          server: freshServer,
          client: clientDoc,
        },
      };
    }

    // Update target for next loop iteration (stripping immutable fields before next CAS)
    lastResolution = resolution;
    preMergeSnapshot = freshServer;
    candidateDoc = sanitizeClientEditPayload(resolution.mergedDocument);
    clientDoc = resolution.mergedDocument;
    currentExpectedVersion = resolution.serverVersion;
    currentBase = freshServer;
  }

  // Exceeded max retries under high contention
  return {
    status: CONFLICT_STATUS.CONFLICT_REQUIRES_ACTION,
    error: 'Exceeded maximum conflict resolution retries due to concurrent racing writers',
    currentVersion: currentExpectedVersion,
    retryable: true,
  };
}
