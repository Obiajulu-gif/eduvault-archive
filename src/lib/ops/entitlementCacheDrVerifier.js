/**
 * Entitlement cache rebuild verification after disaster recovery (Issue #1198).
 *
 * After a disaster-recovery restore or failover, `entitlement_cache` can lag
 * authoritative `purchases` and `refunds`, retain pre-failover network/contract
 * bindings or stale `cacheVersion` values, or — worst of all — leave refunded /
 * disputed / expired entitlements marked `active: true`.
 *
 * This module provides a testable, fail-closed vertical slice that:
 * 1. Derives authoritative post-DR entitlement expectations from `purchases`,
 *    `refunds`, and `materials` (including revoking settlement states).
 * 2. Verifies `entitlement_cache` against those expectations and classifies
 *    every discrepancy (security leaks, missing entries, stale cacheVersion,
 *    network/contract/contentHash binding mismatches, source version lag).
 * 3. Executes dry-run-first, retry-resilient DR rebuilds with a pre-rebuild
 *    rollback snapshot and mandatory post-rebuild verification gate.
 * 4. Automatically rolls back to the pre-rebuild snapshot if writes fail
 *    mid-batch or post-rebuild verification detects unresolved drift/leaks.
 *
 * Preserves existing `entitlement_cache` contracts used by `src/lib/entitlement.js`
 * and `scripts/rebuild-entitlement-cache.mjs`.
 */

import crypto from "node:crypto";
import { canonicalize } from "../canonical.js";
import { AppError } from "../errors/AppError.js";
import { COLLECTIONS } from "../backend/schemaContracts.js";

export const DR_CACHE_VERIFY_SCHEMA_VERSION = "entitlement-cache-dr-v1";

export const DR_CACHE_VIOLATION_CODES = Object.freeze({
  MISSING_ENTITLEMENT: "missing_entitlement",
  EXTRA_ACTIVE_ENTITLEMENT: "extra_active_entitlement",
  REVOKED_STILL_ACTIVE: "revoked_still_active",
  STATE_MISMATCH: "state_mismatch",
  STALE_CACHE_VERSION: "stale_cache_version",
  BINDING_MISMATCH: "binding_mismatch",
  STALE_SOURCE_VERSION: "stale_source_version",
});

export const DR_READINESS_STATUS = Object.freeze({
  READY: "READY",
  DRIFT_DETECTED: "DRIFT_DETECTED",
  BLOCKED_SECURITY_LEAK: "BLOCKED_SECURITY_LEAK",
});

export const DR_VERIFY_ROLES = Object.freeze(["admin", "operator", "auditor", "system"]);
export const DR_REBUILD_ROLES = Object.freeze(["admin", "operator", "system"]);

const ACTIVE_PURCHASE_STATUSES = new Set(["confirmed", "settled", "completed"]);
const SETTLED_REFUND_STATUSES = new Set(["settled", "completed", "refunded"]);
const REVOKING_SETTLEMENT_STATES = new Set(["Refunded", "Disputed", "Expired"]);

const SECURITY_LEAK_CODES = new Set([
  DR_CACHE_VIOLATION_CODES.REVOKED_STILL_ACTIVE,
  DR_CACHE_VIOLATION_CODES.EXTRA_ACTIVE_ENTITLEMENT,
]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function compareLex(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normalizeWallet(value) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeMaterialId(value) {
  return String(value ?? "").trim();
}

function pairKey(buyerAddress, materialId) {
  return `${normalizeWallet(buyerAddress)}::${normalizeMaterialId(materialId)}`;
}

function extractMaterialContentHash(material) {
  if (!material || typeof material !== "object") return null;
  return (
    material.ipfsCid ??
    material.cid ??
    material.fileHash ??
    material.storageKey ??
    material.fileUrl ??
    null
  );
}

function toEpochMs(value) {
  if (value === null || value === undefined || value === "") return null;
  const ts = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(ts) ? null : ts;
}

/**
 * Fail-closed RBAC gate for DR entitlement cache operations.
 */
export function authorizeDrEntitlementCacheAction({
  actor,
  action = "verify",
  authorizedRoles = action === "verify" ? DR_VERIFY_ROLES : DR_REBUILD_ROLES,
  authorize,
} = {}) {
  if (!actor || (typeof actor === "object" && !actor.role && !actor.id && !actor.address)) {
    throw new AppError("AUTH_UNAUTHENTICATED", {
      message: "Authentication is required for DR entitlement cache verification.",
      details: { action },
    });
  }

  if (typeof authorize === "function") {
    const allowed = authorize({ actor, action });
    if (!allowed) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Actor is not authorized for DR entitlement cache operations.",
        details: { action },
      });
    }
    return { authorized: true, role: typeof actor === "string" ? actor : actor.role ?? "custom" };
  }

  const role = String(typeof actor === "string" ? actor : actor.role || "").trim().toLowerCase();
  if (!role || !authorizedRoles.includes(role)) {
    throw new AppError("AUTH_FORBIDDEN", {
      message: "Insufficient role for DR entitlement cache operations.",
      details: { action, role: role || null, requiredRoles: authorizedRoles },
    });
  }

  return { authorized: true, role };
}

async function withRetries(fn, { maxRetries = 2, retryDelayMs = 10, sleep = defaultSleep } = {}) {
  let attempts = 0;
  let lastError;
  while (attempts <= maxRetries) {
    try {
      const value = await fn(attempts);
      return { value, retries: attempts };
    } catch (error) {
      lastError = error;
      if (error instanceof AppError && !error.retryable) {
        throw error;
      }
      if (attempts >= maxRetries) break;
      attempts += 1;
      if (retryDelayMs > 0) {
        await sleep(retryDelayMs * attempts);
      }
    }
  }
  const wrapped = lastError instanceof Error ? lastError : new Error(String(lastError));
  wrapped.retriesAttempted = attempts;
  throw wrapped;
}

async function readAllDocs(db, collectionName) {
  if (!db || typeof db.collection !== "function") return [];
  const col = db.collection(collectionName);
  if (!col || typeof col.find !== "function") return [];
  const cursor = col.find({});
  if (typeof cursor?.toArray === "function") {
    return cursor.toArray();
  }
  const rows = [];
  for await (const doc of cursor) {
    rows.push(doc);
  }
  return rows;
}

/**
 * Derives authoritative post-DR entitlement expectations from `purchases`,
 * `refunds`, and `materials`.
 *
 * Crucially respects revoking settlement states (`Refunded`, `Disputed`,
 * `Expired`) and settled `refunds` so a DR rebuild never resurrects revoked
 * learner access.
 */
export function deriveAuthoritativeEntitlements({
  purchases = [],
  refunds = [],
  materials = [],
  expectedNetwork = null,
  expectedContractId = null,
  expectedCacheVersion = 1,
} = {}) {
  const materialHashById = new Map();
  for (const mat of materials) {
    if (!mat || typeof mat !== "object") continue;
    const ids = [mat._id, mat.materialId].filter((v) => v !== null && v !== undefined).map(normalizeMaterialId);
    const hash = extractMaterialContentHash(mat);
    for (const id of ids) {
      if (id) materialHashById.set(id, hash);
    }
  }

  const refundedPairs = new Map();
  for (const refund of refunds) {
    if (!refund || typeof refund !== "object") continue;
    const status = String(refund.status || "").trim().toLowerCase();
    if (!SETTLED_REFUND_STATUSES.has(status)) continue;
    const buyerAddress = normalizeWallet(refund.buyerAddress ?? refund.walletAddress);
    const materialId = normalizeMaterialId(refund.materialId);
    if (!buyerAddress || !materialId) continue;
    refundedPairs.set(pairKey(buyerAddress, materialId), {
      refundId: refund.refundId ? String(refund.refundId) : refund._id ? String(refund._id) : null,
      settledAt: toEpochMs(refund.settledAt ?? refund.updatedAt ?? refund.createdAt),
    });
  }

  const expectedByKey = new Map();
  for (const purchase of purchases) {
    if (!purchase || typeof purchase !== "object") continue;
    const status = String(purchase.status || "").trim().toLowerCase();
    if (!ACTIVE_PURCHASE_STATUSES.has(status)) continue;

    const buyerAddress = normalizeWallet(purchase.buyerAddress ?? purchase.walletAddress);
    const materialId = normalizeMaterialId(purchase.materialId);
    if (!buyerAddress || !materialId) continue;

    const key = pairKey(buyerAddress, materialId);
    const refundInfo = refundedPairs.get(key);
    const settlementState = purchase.settlementState ? String(purchase.settlementState).trim() : null;
    const isRevoked = Boolean(refundInfo) || (settlementState && REVOKING_SETTLEMENT_STATES.has(settlementState));

    const updatedAtMs = toEpochMs(purchase.updatedAt ?? purchase.purchasedAt ?? purchase.createdAt);
    const sourceVersion =
      purchase.version !== undefined && purchase.version !== null
        ? String(purchase.version)
        : updatedAtMs !== null
          ? String(updatedAtMs)
          : null;

    expectedByKey.set(key, {
      key,
      buyerAddress,
      materialId,
      active: !isRevoked,
      state: isRevoked ? "revoked" : "finalized",
      purchaseId: purchase.purchaseId ? String(purchase.purchaseId) : purchase._id ? String(purchase._id) : null,
      settlementState: refundInfo ? "Refunded" : settlementState ?? "Released",
      sourceVersion,
      updatedAtMs,
      network: expectedNetwork ?? null,
      contractId: expectedContractId ?? null,
      contentHash: materialHashById.get(materialId) ?? purchase.contentHash ?? null,
      cacheVersion: Number(expectedCacheVersion),
    });
  }

  const orderedEntries = [...expectedByKey.values()].sort((a, b) => compareLex(a.key, b.key));
  const canonicalProjection = orderedEntries.map((e) => ({
    buyerAddress: e.buyerAddress,
    materialId: e.materialId,
    active: e.active,
    state: e.state,
    purchaseId: e.purchaseId,
    settlementState: e.settlementState,
    sourceVersion: e.sourceVersion,
    network: e.network,
    contractId: e.contractId,
    contentHash: e.contentHash,
    cacheVersion: e.cacheVersion,
  }));

  const expectedDigest = sha256Hex(
    canonicalize({
      schemaVersion: DR_CACHE_VERIFY_SCHEMA_VERSION,
      count: canonicalProjection.length,
      entries: canonicalProjection,
    })
  );

  return {
    expectedByKey,
    orderedEntries,
    expectedDigest,
    activeCount: orderedEntries.filter((e) => e.active).length,
    revokedCount: orderedEntries.filter((e) => !e.active).length,
  };
}

/**
 * Compares live `entitlement_cache` entries against authoritative post-DR
 * expectations and classifies every drift or security violation.
 */
export function compareDrEntitlementCache({
  expectedByKey,
  cacheDocs = [],
  expectedNetwork = null,
  expectedContractId = null,
  expectedCacheVersion = 1,
  staleToleranceMs = 0,
} = {}) {
  const cacheByKey = new Map();
  for (const doc of cacheDocs) {
    if (!doc || typeof doc !== "object") continue;
    const buyerAddress = normalizeWallet(doc.buyerAddress ?? doc.walletAddress);
    const materialId = normalizeMaterialId(doc.materialId);
    if (!buyerAddress || !materialId) continue;
    const key = pairKey(buyerAddress, materialId);
    cacheByKey.set(key, {
      key,
      buyerAddress,
      materialId,
      active: doc.active !== false && String(doc.state || "").toLowerCase() !== "revoked",
      state: doc.state ? String(doc.state).toLowerCase() : doc.active === false ? "revoked" : "finalized",
      cacheVersion: doc.cacheVersion !== undefined && doc.cacheVersion !== null ? Number(doc.cacheVersion) : 0,
      sourceVersion: doc.sourceVersion !== undefined && doc.sourceVersion !== null ? String(doc.sourceVersion) : null,
      updatedAtMs: toEpochMs(doc.updatedAt),
      network: doc.network ?? null,
      contractId: doc.contractId ?? null,
      contentHash: doc.contentHash ?? null,
      purchaseId: doc.purchaseId ?? null,
      settlementState: doc.settlementState ?? null,
    });
  }

  const violations = [];

  for (const [key, expected] of [...expectedByKey.entries()].sort((a, b) => compareLex(a[0], b[0]))) {
    const cached = cacheByKey.get(key);

    if (!expected.active) {
      // Authoritatively revoked: cache MUST NOT be active!
      if (cached && cached.active) {
        violations.push({
          code: DR_CACHE_VIOLATION_CODES.REVOKED_STILL_ACTIVE,
          buyerAddress: expected.buyerAddress,
          materialId: expected.materialId,
          settlementState: expected.settlementState,
          cachedState: cached.state,
        });
      }
      continue;
    }

    if (!cached) {
      violations.push({
        code: DR_CACHE_VIOLATION_CODES.MISSING_ENTITLEMENT,
        buyerAddress: expected.buyerAddress,
        materialId: expected.materialId,
        purchaseId: expected.purchaseId,
      });
      continue;
    }

    if (!cached.active) {
      violations.push({
        code: DR_CACHE_VIOLATION_CODES.STATE_MISMATCH,
        buyerAddress: expected.buyerAddress,
        materialId: expected.materialId,
        expectedState: expected.state,
        actualState: cached.state,
      });
      continue;
    }

    if (cached.cacheVersion < Number(expectedCacheVersion)) {
      violations.push({
        code: DR_CACHE_VIOLATION_CODES.STALE_CACHE_VERSION,
        buyerAddress: expected.buyerAddress,
        materialId: expected.materialId,
        expectedCacheVersion: Number(expectedCacheVersion),
        actualCacheVersion: cached.cacheVersion,
      });
    }

    const bindingDiffs = [];
    if (expectedNetwork && cached.network !== expectedNetwork) {
      bindingDiffs.push({ field: "network", expected: expectedNetwork, actual: cached.network });
    }
    if (expectedContractId && cached.contractId !== expectedContractId) {
      bindingDiffs.push({ field: "contractId", expected: expectedContractId, actual: cached.contractId });
    }
    if (expected.contentHash && cached.contentHash !== expected.contentHash) {
      bindingDiffs.push({ field: "contentHash", expected: expected.contentHash, actual: cached.contentHash });
    }
    if (bindingDiffs.length > 0) {
      violations.push({
        code: DR_CACHE_VIOLATION_CODES.BINDING_MISMATCH,
        buyerAddress: expected.buyerAddress,
        materialId: expected.materialId,
        mismatches: bindingDiffs,
      });
    }

    if (expected.sourceVersion !== null) {
      if (cached.sourceVersion === null || cached.sourceVersion !== expected.sourceVersion) {
        violations.push({
          code: DR_CACHE_VIOLATION_CODES.STALE_SOURCE_VERSION,
          buyerAddress: expected.buyerAddress,
          materialId: expected.materialId,
          expectedSourceVersion: expected.sourceVersion,
          actualSourceVersion: cached.sourceVersion,
        });
      }
    } else if (
      expected.updatedAtMs !== null &&
      (cached.updatedAtMs === null || expected.updatedAtMs - cached.updatedAtMs > staleToleranceMs)
    ) {
      violations.push({
        code: DR_CACHE_VIOLATION_CODES.STALE_SOURCE_VERSION,
        buyerAddress: expected.buyerAddress,
        materialId: expected.materialId,
        expectedUpdatedAtMs: expected.updatedAtMs,
        actualUpdatedAtMs: cached.updatedAtMs,
      });
    }
  }

  for (const [key, cached] of [...cacheByKey.entries()].sort((a, b) => compareLex(a[0], b[0]))) {
    if (!cached.active) continue;
    if (!expectedByKey.has(key)) {
      violations.push({
        code: DR_CACHE_VIOLATION_CODES.EXTRA_ACTIVE_ENTITLEMENT,
        buyerAddress: cached.buyerAddress,
        materialId: cached.materialId,
        cachedState: cached.state,
      });
    }
  }

  violations.sort((a, b) => compareLex(canonicalize(a), canonicalize(b)));

  const hasSecurityLeak = violations.some((v) => SECURITY_LEAK_CODES.has(v.code));
  const drReadinessStatus =
    violations.length === 0
      ? DR_READINESS_STATUS.READY
      : hasSecurityLeak
        ? DR_READINESS_STATUS.BLOCKED_SECURITY_LEAK
        : DR_READINESS_STATUS.DRIFT_DETECTED;

  const actualCanonical = [...cacheByKey.values()]
    .sort((a, b) => compareLex(a.key, b.key))
    .map((c) => ({
      buyerAddress: c.buyerAddress,
      materialId: c.materialId,
      active: c.active,
      state: c.state,
      purchaseId: c.purchaseId,
      settlementState: c.settlementState,
      sourceVersion: c.sourceVersion,
      network: c.network,
      contractId: c.contractId,
      contentHash: c.contentHash,
      cacheVersion: c.cacheVersion,
    }));

  const actualDigest = sha256Hex(
    canonicalize({
      schemaVersion: DR_CACHE_VERIFY_SCHEMA_VERSION,
      count: actualCanonical.length,
      entries: actualCanonical,
    })
  );

  const byCode = Object.fromEntries(
    Object.values(DR_CACHE_VIOLATION_CODES).map((code) => [
      code,
      violations.filter((v) => v.code === code).length,
    ])
  );

  return {
    ok: violations.length === 0,
    drReadinessStatus,
    hasSecurityLeak,
    actualDigest,
    cachedTotalCount: cacheByKey.size,
    cachedActiveCount: [...cacheByKey.values()].filter((c) => c.active).length,
    violationCount: violations.length,
    byCode,
    violations,
  };
}

/**
 * Read-only verification of `entitlement_cache` after disaster recovery.
 */
export async function verifyEntitlementCacheAfterDr({
  db,
  actor,
  authorize,
  expectedNetwork = null,
  expectedContractId = null,
  expectedCacheVersion = 1,
  staleToleranceMs = 0,
  maxRetries = 2,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const auth = authorizeDrEntitlementCacheAction({ actor, action: "verify", authorize });

  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "verifyEntitlementCacheAfterDr requires a valid db handle.",
      details: { field: "db" },
    });
  }

  const loaded = await withRetries(
    async () => {
      const [purchases, refunds, materials, cacheDocs] = await Promise.all([
        readAllDocs(db, COLLECTIONS.purchases),
        readAllDocs(db, COLLECTIONS.refunds),
        readAllDocs(db, COLLECTIONS.materials),
        readAllDocs(db, COLLECTIONS.entitlementCache),
      ]);
      return { purchases, refunds, materials, cacheDocs };
    },
    { maxRetries, retryDelayMs, sleep }
  );

  const derived = deriveAuthoritativeEntitlements({
    purchases: loaded.value.purchases,
    refunds: loaded.value.refunds,
    materials: loaded.value.materials,
    expectedNetwork,
    expectedContractId,
    expectedCacheVersion,
  });

  const comparison = compareDrEntitlementCache({
    expectedByKey: derived.expectedByKey,
    cacheDocs: loaded.value.cacheDocs,
    expectedNetwork,
    expectedContractId,
    expectedCacheVersion,
    staleToleranceMs,
  });

  const timestamp = now() instanceof Date ? now().toISOString() : new Date(now()).toISOString();
  const actorId = typeof actor === "string" ? actor : actor.id || actor.address || auth.role;

  const report = {
    schemaVersion: DR_CACHE_VERIFY_SCHEMA_VERSION,
    ok: comparison.ok,
    drReadinessStatus: comparison.drReadinessStatus,
    hasSecurityLeak: comparison.hasSecurityLeak,
    expectedDigest: derived.expectedDigest,
    actualDigest: comparison.actualDigest,
    expectedActiveCount: derived.activeCount,
    expectedRevokedCount: derived.revokedCount,
    cachedTotalCount: comparison.cachedTotalCount,
    cachedActiveCount: comparison.cachedActiveCount,
    violationCount: comparison.violationCount,
    byCode: comparison.byCode,
    violations: comparison.violations,
    retriesUsed: loaded.retries,
    verifiedAt: timestamp,
    verifiedBy: actorId,
  };

  if (typeof auditSink === "function") {
    await auditSink({
      action: "dr.entitlement_cache_verified",
      actor: actorId,
      ok: report.ok,
      drReadinessStatus: report.drReadinessStatus,
      violationCount: report.violationCount,
      expectedDigest: report.expectedDigest,
      actualDigest: report.actualDigest,
      timestamp,
    });
  }

  return report;
}

/**
 * Restores `entitlement_cache` to a previously captured pre-rebuild snapshot.
 * Used both for automatic failure recovery and manual operator rollback.
 */
export async function rollbackDrEntitlementCacheRebuild({
  db,
  rollbackSnapshot,
  actor,
  authorize,
  reason = "dr_rebuild_rollback",
  batchSize = 500,
  maxRetries = 2,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const auth = authorizeDrEntitlementCacheAction({ actor, action: "rollback", authorize });

  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "rollbackDrEntitlementCacheRebuild requires a valid db handle.",
      details: { field: "db" },
    });
  }
  if (!rollbackSnapshot || !Array.isArray(rollbackSnapshot.entries)) {
    throw new AppError("VALIDATION_FIELD", {
      message: "rollbackSnapshot with entries array is required.",
      details: { field: "rollbackSnapshot" },
    });
  }

  const col = db.collection(COLLECTIONS.entitlementCache);
  let retriesUsed = 0;

  const delRes = await withRetries(() => col.deleteMany({}), { maxRetries, retryDelayMs, sleep });
  retriesUsed += delRes.retries;

  let restoredCount = 0;
  for (let i = 0; i < rollbackSnapshot.entries.length; i += batchSize) {
    const chunk = rollbackSnapshot.entries.slice(i, i + batchSize).map((doc) => ({ ...doc }));
    if (chunk.length === 0) continue;
    const insRes = await withRetries(() => col.insertMany(chunk), {
      maxRetries,
      retryDelayMs,
      sleep,
    });
    retriesUsed += insRes.retries;
    restoredCount += insRes.value?.insertedCount ?? chunk.length;
  }

  const timestamp = now() instanceof Date ? now().toISOString() : new Date(now()).toISOString();
  const actorId = typeof actor === "string" ? actor : actor.id || actor.address || auth.role;

  if (typeof auditSink === "function") {
    await auditSink({
      action: "dr.entitlement_cache_rolled_back",
      actor: actorId,
      restoredCount,
      snapshotDigest: rollbackSnapshot.snapshotDigest ?? null,
      reason,
      retriesUsed,
      timestamp,
    });
  }

  return {
    ok: true,
    restoredCount,
    snapshotDigest: rollbackSnapshot.snapshotDigest ?? null,
    reason,
    retriesUsed,
    rolledBackAt: timestamp,
  };
}

/**
 * Executes a dry-run-first, snapshot-protected DR entitlement cache rebuild
 * followed by mandatory post-rebuild verification.
 *
 * If writes fail or post-rebuild verification fails, automatically rolls back
 * to `rollbackSnapshot` when `rollbackOnFailure` is true (default).
 */
export async function executeDrEntitlementCacheRebuild({
  db,
  actor,
  authorize,
  dryRun = true,
  expectedNetwork = null,
  expectedContractId = null,
  expectedCacheVersion = 1,
  staleToleranceMs = 0,
  batchSize = 500,
  rollbackOnFailure = true,
  maxRetries = 2,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const auth = authorizeDrEntitlementCacheAction({ actor, action: "rebuild", authorize });

  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "executeDrEntitlementCacheRebuild requires a valid db handle.",
      details: { field: "db" },
    });
  }

  const actorId = typeof actor === "string" ? actor : actor.id || actor.address || auth.role;
  const runDate = now() instanceof Date ? now() : new Date(now());
  const timestamp = runDate.toISOString();
  let retriesUsed = 0;

  // 1. Load source collections + current cache with retries
  const loaded = await withRetries(
    async () => {
      const [purchases, refunds, materials, cacheDocs] = await Promise.all([
        readAllDocs(db, COLLECTIONS.purchases),
        readAllDocs(db, COLLECTIONS.refunds),
        readAllDocs(db, COLLECTIONS.materials),
        readAllDocs(db, COLLECTIONS.entitlementCache),
      ]);
      return { purchases, refunds, materials, cacheDocs };
    },
    { maxRetries, retryDelayMs, sleep }
  );
  retriesUsed += loaded.retries;

  const derived = deriveAuthoritativeEntitlements({
    purchases: loaded.value.purchases,
    refunds: loaded.value.refunds,
    materials: loaded.value.materials,
    expectedNetwork,
    expectedContractId,
    expectedCacheVersion,
  });

  const before = compareDrEntitlementCache({
    expectedByKey: derived.expectedByKey,
    cacheDocs: loaded.value.cacheDocs,
    expectedNetwork,
    expectedContractId,
    expectedCacheVersion,
    staleToleranceMs,
  });

  // Capture pre-rebuild snapshot deterministically for rollback
  const snapshotEntries = loaded.value.cacheDocs.map((doc) => ({ ...doc }));
  const snapshotDigest = sha256Hex(
    canonicalize(
      snapshotEntries
        .map((d) => ({
          buyerAddress: normalizeWallet(d.buyerAddress ?? d.walletAddress),
          materialId: normalizeMaterialId(d.materialId),
          active: d.active !== false,
          state: d.state ?? null,
          cacheVersion: d.cacheVersion ?? 0,
        }))
        .sort((a, b) => compareLex(`${a.buyerAddress}::${a.materialId}`, `${b.buyerAddress}::${b.materialId}`))
    )
  );
  const rollbackSnapshot = {
    capturedAt: timestamp,
    snapshotDigest,
    entryCount: snapshotEntries.length,
    entries: snapshotEntries,
  };

  if (dryRun) {
    return {
      schemaVersion: DR_CACHE_VERIFY_SCHEMA_VERSION,
      dryRun: true,
      ok: before.ok,
      drReadinessStatus: before.drReadinessStatus,
      expectedDigest: derived.expectedDigest,
      before,
      after: null,
      plannedWrites: derived.orderedEntries.length,
      deletedCount: 0,
      insertedCount: 0,
      rolledBack: false,
      rollbackResult: null,
      rollbackSnapshot,
      retriesUsed,
      executedAt: timestamp,
      executedBy: actorId,
    };
  }

  // 2. Apply full DR rebuild into `entitlement_cache`
  const col = db.collection(COLLECTIONS.entitlementCache);
  const docsToInsert = derived.orderedEntries.map((entry) => ({
    buyerAddress: entry.buyerAddress,
    materialId: entry.materialId,
    active: entry.active,
    state: entry.state,
    source: "dr-rebuild",
    purchaseId: entry.purchaseId,
    settlementState: entry.settlementState,
    network: entry.network,
    contractId: entry.contractId,
    contentHash: entry.contentHash,
    cacheVersion: entry.cacheVersion,
    sourceVersion: entry.sourceVersion,
    checkedAt: runDate,
    rebuiltAt: runDate,
    updatedAt: runDate,
    createdAt: runDate,
  }));

  let deletedCount = 0;
  let insertedCount = 0;

  try {
    const delRes = await withRetries(() => col.deleteMany({}), {
      maxRetries,
      retryDelayMs,
      sleep,
    });
    retriesUsed += delRes.retries;
    deletedCount = delRes.value?.deletedCount ?? 0;

    for (let i = 0; i < docsToInsert.length; i += batchSize) {
      const chunk = docsToInsert.slice(i, i + batchSize);
      const insRes = await withRetries(() => col.insertMany(chunk), {
        maxRetries,
        retryDelayMs,
        sleep,
      });
      retriesUsed += insRes.retries;
      insertedCount += insRes.value?.insertedCount ?? chunk.length;
    }
  } catch (error) {
    let rollbackResult = null;
    if (rollbackOnFailure) {
      rollbackResult = await rollbackDrEntitlementCacheRebuild({
        db,
        rollbackSnapshot,
        actor,
        authorize,
        reason: `auto_rollback_write_failure:${error.message}`,
        batchSize,
        maxRetries,
        retryDelayMs,
        sleep,
        now,
        auditSink,
      });
    }

    return {
      schemaVersion: DR_CACHE_VERIFY_SCHEMA_VERSION,
      dryRun: false,
      ok: false,
      drReadinessStatus: DR_READINESS_STATUS.DRIFT_DETECTED,
      expectedDigest: derived.expectedDigest,
      before,
      after: null,
      deletedCount,
      insertedCount,
      error: error.message,
      rolledBack: Boolean(rollbackResult?.ok),
      rollbackResult,
      rollbackSnapshot,
      retriesUsed: retriesUsed + (error.retriesAttempted ?? 0),
      executedAt: timestamp,
      executedBy: actorId,
    };
  }

  // 3. Mandatory post-rebuild verification gate
  const afterDocs = await withRetries(() => readAllDocs(db, COLLECTIONS.entitlementCache), {
    maxRetries,
    retryDelayMs,
    sleep,
  });
  retriesUsed += afterDocs.retries;

  const after = compareDrEntitlementCache({
    expectedByKey: derived.expectedByKey,
    cacheDocs: afterDocs.value,
    expectedNetwork,
    expectedContractId,
    expectedCacheVersion,
    staleToleranceMs,
  });

  let rollbackResult = null;
  if (!after.ok && rollbackOnFailure) {
    rollbackResult = await rollbackDrEntitlementCacheRebuild({
      db,
      rollbackSnapshot,
      actor,
      authorize,
      reason: `auto_rollback_post_verify_failed:${after.drReadinessStatus}`,
      batchSize,
      maxRetries,
      retryDelayMs,
      sleep,
      now,
      auditSink,
    });
  }

  const report = {
    schemaVersion: DR_CACHE_VERIFY_SCHEMA_VERSION,
    dryRun: false,
    ok: after.ok,
    drReadinessStatus: after.drReadinessStatus,
    expectedDigest: derived.expectedDigest,
    before,
    after,
    deletedCount,
    insertedCount,
    rolledBack: Boolean(rollbackResult?.ok),
    rollbackResult,
    rollbackSnapshot,
    retriesUsed,
    executedAt: timestamp,
    executedBy: actorId,
  };

  if (typeof auditSink === "function") {
    await auditSink({
      action: "dr.entitlement_cache_rebuilt",
      actor: actorId,
      ok: report.ok,
      drReadinessStatus: report.drReadinessStatus,
      deletedCount,
      insertedCount,
      rolledBack: report.rolledBack,
      expectedDigest: derived.expectedDigest,
      actualDigest: after.actualDigest,
      timestamp,
    });
  }

  return report;
}
