/**
 * Stale-index detection and repair workflow (#1279).
 *
 * Provides a reusable, dry-run-first workflow to detect index drift against
 * authoritative source collections, execute bounded repairs with retries, and
 * restore pre-repair snapshots on rollback. Complements the Mongo-specific
 * search projection repairer (`src/lib/backend/searchIndexRepair.js`) without
 * altering existing contracts.
 */

import crypto from "node:crypto";

export const STALE_INDEX_REASONS = Object.freeze({
  ORPHANED_ENTRY: "orphaned_entry",
  VISIBILITY_DRIFT: "visibility_drift",
  MISSING_ENTRY: "missing_entry",
  VERSION_LAG: "version_lag",
  CHECKSUM_MISMATCH: "checksum_mismatch",
  TTL_EXPIRED: "ttl_expired",
});

export const STALE_REPAIR_ACTIONS = Object.freeze({
  REMOVE_ORPHAN: "remove_orphan",
  REMOVE_RESTRICTED: "remove_restricted",
  INSERT_MISSING: "insert_missing",
  REINDEX: "reindex",
});

export const DEFAULT_MAX_STALE_AGE_MS = 3_600_000;
export const DEFAULT_MAX_REPAIR_ITEMS = 500;
export const MAX_REPAIR_ITEMS = 5_000;

const DETECT_ROLES = new Set([
  "admin",
  "auditor",
  "deployer",
  "maintainer",
  "operator",
  "system",
]);
const REPAIR_ROLES = new Set(["admin", "deployer", "maintainer", "system"]);

function createWorkflowError(code, message, statusCode, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  err.details = details;
  return err;
}

function canonicalString(value) {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalString(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalString(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function defaultIsIndexable(record) {
  if (!record || typeof record !== "object") return false;
  if (record.isDeleted || record.deleted || record.archived || record.isArchived) {
    return false;
  }
  if (record.creatorSuspended || record.legalTombstone) {
    return false;
  }
  if (record.visibility !== undefined && record.visibility !== "public") {
    return false;
  }
  return true;
}

export function defaultComputeChecksum(record) {
  if (!record || typeof record !== "object") return null;
  const copy = { ...record };
  delete copy.indexedAt;
  delete copy.checksum;
  return crypto
    .createHash("sha256")
    .update(canonicalString(copy))
    .digest("hex");
}

function resolveRecordId(record) {
  const id = record?.id ?? record?._id ?? record?.materialId;
  return id !== undefined && id !== null ? String(id) : null;
}

/**
 * Enforce role and permission checks for stale-index detection, repair, and
 * rollback operations.
 */
export function assertStaleIndexAccess({ actor, action = "detect" }) {
  if (!actor || typeof actor !== "object") {
    throw createWorkflowError(
      "AUTH_UNAUTHENTICATED",
      "Authentication is required for stale-index workflow operations.",
      401,
      { action }
    );
  }

  if (actor.isCli === true) {
    return true;
  }

  const role = String(actor.role || "").trim().toLowerCase();
  const permissions = Array.isArray(actor.permissions) ? actor.permissions : [];

  if (
    permissions.includes("*") ||
    permissions.includes("system:repair") ||
    permissions.includes("catalog:manage")
  ) {
    return true;
  }

  if (action === "detect") {
    if (DETECT_ROLES.has(role) || permissions.includes("index:read")) {
      return true;
    }
  } else if (action === "repair" || action === "rollback") {
    if (REPAIR_ROLES.has(role)) {
      return true;
    }
  }

  throw createWorkflowError(
    "AUTH_FORBIDDEN",
    `Actor is not authorized for stale-index "${action}" operation.`,
    403,
    { action, role: role || null }
  );
}

/**
 * Pure detector comparing authoritative source records against current index
 * entries to identify orphaned, restricted, missing, version-lagged,
 * checksum-mismatched, and TTL-expired index entries.
 */
export function detectStaleIndexEntries({
  sourceRecords = [],
  indexEntries = [],
  now = new Date(),
  maxStaleAgeMs = DEFAULT_MAX_STALE_AGE_MS,
  isIndexable = defaultIsIndexable,
  computeChecksum = defaultComputeChecksum,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (Number.isNaN(nowMs)) {
    throw createWorkflowError(
      "VALIDATION_FAILED",
      "Invalid reference timestamp for stale-index detection.",
      400,
      { field: "now" }
    );
  }
  if (!Number.isFinite(maxStaleAgeMs) || maxStaleAgeMs < 0) {
    throw createWorkflowError(
      "VALIDATION_FAILED",
      "maxStaleAgeMs must be a non-negative finite number.",
      400,
      { field: "maxStaleAgeMs" }
    );
  }

  const sourceById = new Map();
  for (const source of sourceRecords) {
    const id = resolveRecordId(source);
    if (id) sourceById.set(id, source);
  }

  const indexById = new Map();
  for (const entry of indexEntries) {
    const id = resolveRecordId(entry);
    if (id) indexById.set(id, entry);
  }

  const findings = [];
  const byReason = {
    [STALE_INDEX_REASONS.ORPHANED_ENTRY]: 0,
    [STALE_INDEX_REASONS.VISIBILITY_DRIFT]: 0,
    [STALE_INDEX_REASONS.MISSING_ENTRY]: 0,
    [STALE_INDEX_REASONS.VERSION_LAG]: 0,
    [STALE_INDEX_REASONS.CHECKSUM_MISMATCH]: 0,
    [STALE_INDEX_REASONS.TTL_EXPIRED]: 0,
  };

  function recordFinding(finding) {
    findings.push(finding);
    byReason[finding.reason] = (byReason[finding.reason] || 0) + 1;
  }

  // 1. Inspect every existing index entry against the authoritative source.
  for (const [id, indexEntry] of indexById.entries()) {
    const source = sourceById.get(id);
    if (!source) {
      recordFinding({
        id,
        reason: STALE_INDEX_REASONS.ORPHANED_ENTRY,
        action: STALE_REPAIR_ACTIONS.REMOVE_ORPHAN,
        source: null,
        indexEntry,
      });
      continue;
    }

    if (!isIndexable(source)) {
      recordFinding({
        id,
        reason: STALE_INDEX_REASONS.VISIBILITY_DRIFT,
        action: STALE_REPAIR_ACTIONS.REMOVE_RESTRICTED,
        source,
        indexEntry,
      });
      continue;
    }

    const sourceVersion = Number(source.version ?? 0);
    const indexedVersion = Number(indexEntry.version ?? 0);
    if (indexedVersion < sourceVersion) {
      recordFinding({
        id,
        reason: STALE_INDEX_REASONS.VERSION_LAG,
        action: STALE_REPAIR_ACTIONS.REINDEX,
        source,
        indexEntry,
        details: { indexedVersion, sourceVersion },
      });
      continue;
    }

    const expectedChecksum = computeChecksum(source);
    if (
      expectedChecksum &&
      indexEntry.checksum !== undefined &&
      indexEntry.checksum !== expectedChecksum
    ) {
      recordFinding({
        id,
        reason: STALE_INDEX_REASONS.CHECKSUM_MISMATCH,
        action: STALE_REPAIR_ACTIONS.REINDEX,
        source,
        indexEntry,
        details: {
          indexedChecksum: indexEntry.checksum,
          expectedChecksum,
        },
      });
      continue;
    }

    const indexedAtMs = indexEntry.indexedAt
      ? Date.parse(indexEntry.indexedAt)
      : Number.NaN;
    if (!Number.isNaN(indexedAtMs) && nowMs - indexedAtMs > maxStaleAgeMs) {
      recordFinding({
        id,
        reason: STALE_INDEX_REASONS.TTL_EXPIRED,
        action: STALE_REPAIR_ACTIONS.REINDEX,
        source,
        indexEntry,
        details: {
          ageMs: nowMs - indexedAtMs,
          maxStaleAgeMs,
        },
      });
    }
  }

  // 2. Inspect authoritative indexable records missing from the index.
  for (const [id, source] of sourceById.entries()) {
    if (indexById.has(id)) continue;
    if (!isIndexable(source)) continue;
    recordFinding({
      id,
      reason: STALE_INDEX_REASONS.MISSING_ENTRY,
      action: STALE_REPAIR_ACTIONS.INSERT_MISSING,
      source,
      indexEntry: null,
    });
  }

  return {
    findings,
    summary: {
      totalSource: sourceById.size,
      totalIndexed: indexById.size,
      staleCount: findings.length,
      byReason,
    },
  };
}

/**
 * Restore pre-repair index snapshots in reverse order.
 */
export async function rollbackStaleIndexRepair({
  actor,
  snapshots = [],
  restoreSnapshot,
}) {
  assertStaleIndexAccess({ actor, action: "rollback" });

  if (typeof restoreSnapshot !== "function") {
    throw createWorkflowError(
      "VALIDATION_FAILED",
      "restoreSnapshot callback is required for rollback.",
      400,
      { field: "restoreSnapshot" }
    );
  }

  let rolledBackCount = 0;
  const rollbackFailures = [];

  for (let i = snapshots.length - 1; i >= 0; i -= 1) {
    const snap = snapshots[i];
    try {
      await restoreSnapshot(snap);
      rolledBackCount += 1;
    } catch (err) {
      rollbackFailures.push({
        id: snap.id,
        error: err?.message || "rollback_failed",
      });
    }
  }

  return { rolledBackCount, rollbackFailures };
}

/**
 * Run the end-to-end stale-index detection and repair workflow.
 * Defaults to `dryRun: true` so operators can inspect planned actions before
 * mutating the index.
 */
export async function runStaleIndexRepairWorkflow({
  actor,
  sourceRecords = [],
  indexEntries = [],
  applyRepair = null,
  restoreSnapshot = null,
  dryRun = true,
  maxItems = DEFAULT_MAX_REPAIR_ITEMS,
  maxRetries = 3,
  maxStaleAgeMs = DEFAULT_MAX_STALE_AGE_MS,
  now = new Date(),
  rollbackOnFailure = false,
  isIndexable = defaultIsIndexable,
  computeChecksum = defaultComputeChecksum,
}) {
  assertStaleIndexAccess({ actor, action: dryRun ? "detect" : "repair" });

  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > MAX_REPAIR_ITEMS) {
    throw createWorkflowError(
      "VALIDATION_FAILED",
      `maxItems must be an integer between 1 and ${MAX_REPAIR_ITEMS}.`,
      400,
      { field: "maxItems", max: MAX_REPAIR_ITEMS }
    );
  }

  if (!dryRun && typeof applyRepair !== "function") {
    throw createWorkflowError(
      "VALIDATION_FAILED",
      "applyRepair callback is required when dryRun is false.",
      400,
      { field: "applyRepair" }
    );
  }

  const runId = `stale-index-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const detection = detectStaleIndexEntries({
    sourceRecords,
    indexEntries,
    now,
    maxStaleAgeMs,
    isIndexable,
    computeChecksum,
  });

  const planned = detection.findings.slice(0, maxItems);
  const truncated = detection.findings.length > maxItems;

  if (dryRun) {
    return {
      runId,
      dryRun: true,
      truncated,
      summary: detection.summary,
      planned,
      applied: [],
      failed: [],
      retried: [],
      snapshots: [],
      rolledBack: false,
      rolledBackCount: 0,
      rollbackFailures: [],
    };
  }

  const applied = [];
  const failed = [];
  const retried = [];
  const snapshots = [];

  for (const finding of planned) {
    const preSnapshot = {
      id: finding.id,
      action: finding.action,
      previousEntry: finding.indexEntry ? { ...finding.indexEntry } : null,
    };

    let attempt = 0;
    const retryLimit = Math.max(1, maxRetries);
    let succeeded = false;
    let lastError = null;

    while (attempt < retryLimit) {
      attempt += 1;
      try {
        await applyRepair(finding, { runId, attempt });
        succeeded = true;
        break;
      } catch (err) {
        lastError = err;
        if (!err?.retryable || attempt >= retryLimit) {
          break;
        }
      }
    }

    if (succeeded) {
      snapshots.push(preSnapshot);
      applied.push({
        id: finding.id,
        reason: finding.reason,
        action: finding.action,
        attempts: attempt,
      });
      if (attempt > 1) {
        retried.push({ id: finding.id, attempts: attempt });
      }
    } else {
      failed.push({
        id: finding.id,
        reason: finding.reason,
        action: finding.action,
        error: lastError?.message || "repair_failed",
        attempts: attempt,
      });
      if (rollbackOnFailure) {
        break;
      }
    }
  }

  let rolledBack = false;
  let rolledBackCount = 0;
  let rollbackFailures = [];

  if (
    rollbackOnFailure &&
    failed.length > 0 &&
    snapshots.length > 0 &&
    typeof restoreSnapshot === "function"
  ) {
    rolledBack = true;
    const rb = await rollbackStaleIndexRepair({
      actor,
      snapshots,
      restoreSnapshot,
    });
    rolledBackCount = rb.rolledBackCount;
    rollbackFailures = rb.rollbackFailures;
  }

  return {
    runId,
    dryRun: false,
    truncated,
    summary: detection.summary,
    planned,
    applied: rolledBack ? [] : applied,
    failed,
    retried,
    snapshots,
    rolledBack,
    rolledBackCount,
    rollbackFailures,
  };
}
