/**
 * Deterministic material version diff for learner access (Issue #1200).
 *
 * Allows entitled learners (as well as material owners and admins/operators)
 * to inspect a byte-stable, canonically ordered diff between two versions of a
 * learning material (`fromVersion` -> `toVersion`) without leaking internal or
 * sensitive creator/operator fields.
 *
 * Design guarantees:
 * - Deterministic: reconstructs version snapshots from `materials` and
 *   `material_history`, normalizes via `src/lib/canonical.js`, sorts changes
 *   lexicographically, and produces an invariant SHA-256 `diffDigest` and
 *   `diffId` regardless of history cursor order, key ordering, or retries.
 * - Fail-closed learner authorization: verifies entitlement/ownership/public-free
 *   access, blocks refunded/revoked/suspended learners and quarantined/deleted
 *   materials, and fails closed (503) if the entitlement backend is unavailable.
 * - Field redaction boundary: learners only see `LEARNER_VISIBLE_DIFF_FIELDS`;
 *   sensitive fields (`storageKey`, `ipfsCid`, `moderationNotes`, etc.) are
 *   strictly stripped and never leaked.
 * - Retry-resilient & rollback-aware: retries transient DB/entitlement reads
 *   with bounded backoff, detects version-chain gaps with recovery hints, and
 *   recognizes creator rollbacks (`isNoop`, `revertedToEquivalentState`).
 *
 * Preserves existing `material_history` contracts (`buildMaterialHistoryEntry`
 * in `src/lib/backend/schemaContracts.js`) and `/api/materials/history`.
 */

import crypto from "node:crypto";
import { canonicalize, normalizePayload } from "../canonical.js";
import { AppError } from "../errors/AppError.js";
import { COLLECTIONS } from "../backend/schemaContracts.js";

export const MATERIAL_VERSION_DIFF_SCHEMA_VERSION = "material-version-diff-v1";

export const LEARNER_VISIBLE_DIFF_FIELDS = Object.freeze([
  "title",
  "description",
  "category",
  "subject",
  "level",
  "usageRights",
  "price",
  "visibility",
  "thumbnailUrl",
  "tags",
  "syllabus",
  "contentDigest",
  "fileFormat",
]);

export const INTERNAL_ONLY_DIFF_FIELDS = Object.freeze([
  "storageKey",
  "ipfsCid",
  "cid",
  "fileUrl",
  "internalNotes",
  "moderationNotes",
  "moderationStatus",
  "updatedBy",
  "updatedByEmail",
  "payoutAddress",
  "buyerAddresses",
]);

export const DIFF_CHANGE_TYPE = Object.freeze({
  ADDED: "added",
  REMOVED: "removed",
  MODIFIED: "modified",
});

export const DIFF_IMPACT = Object.freeze({
  NONE: "none",
  METADATA_UPDATE: "metadata_update",
  PRICING_CHANGE: "pricing_change",
  VISIBILITY_CHANGE: "visibility_change",
  LICENSING_CHANGE: "licensing_change",
  CONTENT_UPDATE: "content_update",
});

const FIELD_IMPACT_MAP = Object.freeze({
  title: DIFF_IMPACT.METADATA_UPDATE,
  description: DIFF_IMPACT.METADATA_UPDATE,
  category: DIFF_IMPACT.METADATA_UPDATE,
  subject: DIFF_IMPACT.METADATA_UPDATE,
  level: DIFF_IMPACT.METADATA_UPDATE,
  thumbnailUrl: DIFF_IMPACT.METADATA_UPDATE,
  tags: DIFF_IMPACT.METADATA_UPDATE,
  price: DIFF_IMPACT.PRICING_CHANGE,
  visibility: DIFF_IMPACT.VISIBILITY_CHANGE,
  usageRights: DIFF_IMPACT.LICENSING_CHANGE,
  syllabus: DIFF_IMPACT.CONTENT_UPDATE,
  contentDigest: DIFF_IMPACT.CONTENT_UPDATE,
  fileFormat: DIFF_IMPACT.CONTENT_UPDATE,
});

const IMPACT_RANK = Object.freeze({
  [DIFF_IMPACT.NONE]: 0,
  [DIFF_IMPACT.METADATA_UPDATE]: 10,
  [DIFF_IMPACT.PRICING_CHANGE]: 20,
  [DIFF_IMPACT.VISIBILITY_CHANGE]: 30,
  [DIFF_IMPACT.LICENSING_CHANGE]: 40,
  [DIFF_IMPACT.CONTENT_UPDATE]: 50,
});

const COMPLETED_PURCHASE_STATUSES = new Set(["confirmed", "settled", "completed"]);
const SETTLED_REFUND_STATUSES = new Set(["settled", "completed", "refunded"]);
const REVOKING_SETTLEMENT_STATES = new Set(["Refunded", "Disputed", "Expired"]);
const PRIVILEGED_ROLES = new Set(["admin", "operator"]);
const BLOCKED_MODERATION_STATUSES = new Set(["suspended", "quarantined", "takedown"]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function compareLex(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normalizeAddress(value) {
  return String(value ?? "").trim().toLowerCase();
}

function isMaterialOwner(material, actorAddress) {
  if (!actorAddress) return false;
  return [material?.userAddress, material?.ownerAddress, material?.creatorAddress]
    .filter(Boolean)
    .some((addr) => normalizeAddress(addr) === actorAddress);
}

function isFreePublicMaterial(material) {
  const price = Number(material?.price || 0);
  const visibility = material?.visibility ?? "public";
  return price <= 0 && visibility === "public" && material?.isHidden !== true && material?.hidden !== true;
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

async function defaultAuthorizeMaterialAccess({ db, material, buyerAddress }) {
  const normalizedBuyer = normalizeAddress(buyerAddress);
  const materialId = String(material.materialId || material._id);

  // 1. Suspended buyer check
  const usersCol = db.collection(COLLECTIONS.users);
  if (usersCol && typeof usersCol.findOne === "function") {
    const user = await usersCol.findOne({ walletAddressLower: normalizedBuyer });
    if (user?.status === "suspended" || user?.suspended === true) {
      return { allowed: false, state: "revoked", httpStatus: 403, source: "buyer-suspended" };
    }
  }

  // 2. Sticky revocation in entitlement_cache
  const cacheCol = db.collection(COLLECTIONS.entitlementCache);
  if (cacheCol && typeof cacheCol.findOne === "function") {
    const cached = await cacheCol.findOne({ materialId, buyerAddress: normalizedBuyer });
    if (cached && (cached.state === "revoked" || cached.active === false)) {
      return { allowed: false, state: "revoked", httpStatus: 403, source: cached.source || "cache-revoked" };
    }
  }

  // 3. Settled refund check
  const refundsCol = db.collection(COLLECTIONS.refunds);
  if (refundsCol && typeof refundsCol.findOne === "function") {
    const refund = await refundsCol.findOne({ materialId, buyerAddress: normalizedBuyer });
    if (refund && SETTLED_REFUND_STATUSES.has(String(refund.status || "").toLowerCase())) {
      return { allowed: false, state: "revoked", httpStatus: 403, source: "refund-settled" };
    }
  }

  // 4. Purchase lookup
  const purchasesCol = db.collection(COLLECTIONS.purchases);
  const purchase = purchasesCol && typeof purchasesCol.findOne === "function"
    ? await purchasesCol.findOne({ materialId, buyerAddress: normalizedBuyer })
    : null;

  if (!purchase) {
    return { allowed: false, state: "not_entitled", httpStatus: 403, source: "not-found" };
  }

  if (!COMPLETED_PURCHASE_STATUSES.has(String(purchase.status || "").toLowerCase())) {
    return { allowed: false, state: "not_entitled", httpStatus: 403, source: "purchases-db-incomplete" };
  }

  if (purchase.settlementState && REVOKING_SETTLEMENT_STATES.has(purchase.settlementState)) {
    return { allowed: false, state: "revoked", httpStatus: 403, source: "purchases-db-revoked" };
  }

  return { allowed: true, state: "finalized", httpStatus: 200, source: "purchases-db" };
}

/**
 * Fail-closed authorization for learner/creator/admin material version diff access.
 */
export async function authorizeLearnerVersionDiff({
  db,
  material,
  actor,
  includeInternalMetadata = false,
  authorizeAccess = defaultAuthorizeMaterialAccess,
} = {}) {
  if (!actor || (typeof actor === "object" && !actor.id && !actor.address && !actor.walletAddress && !actor.role)) {
    throw new AppError("AUTH_UNAUTHENTICATED", {
      message: "Authentication is required to view material version diffs.",
    });
  }

  const role = String(typeof actor === "string" ? actor : actor.role || "learner").trim().toLowerCase();
  const actorAddr = normalizeAddress(
    typeof actor === "string" ? "" : actor.walletAddress || actor.address || actor.id
  );
  const isPrivileged = PRIVILEGED_ROLES.has(role);
  const isOwner = isMaterialOwner(material, actorAddr);

  if (includeInternalMetadata && !isPrivileged && !isOwner) {
    throw new AppError("AUTH_FORBIDDEN", {
      message: "Learners cannot request internal metadata in version diffs.",
      details: { reason: "internal_metadata_forbidden" },
    });
  }

  if (isPrivileged || isOwner) {
    return {
      authorized: true,
      audienceScope: includeInternalMetadata ? (isPrivileged ? "operator" : "creator") : "learner",
      accessSource: isPrivileged ? "privileged-role" : "owner",
    };
  }

  // Non-privileged learners cannot inspect deleted, suspended, or quarantined materials
  if (material.isDeleted === true) {
    throw new AppError("NOT_FOUND_MATERIAL", {
      message: "The learning material could not be found.",
    });
  }
  if (
    material.moderationStatus &&
    BLOCKED_MODERATION_STATUSES.has(String(material.moderationStatus).toLowerCase())
  ) {
    throw new AppError("STORAGE_QUARANTINED", {
      message: "This material is quarantined or suspended and its version diff is unavailable.",
      details: { moderationStatus: material.moderationStatus },
    });
  }

  if (isFreePublicMaterial(material)) {
    return {
      authorized: true,
      audienceScope: "learner",
      accessSource: "free-public",
    };
  }

  if (material.visibility === "private" || material.isHidden === true || material.hidden === true) {
    // Private materials require an explicit active entitlement even if price is 0
    if (!actorAddr) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Wallet address is required to verify entitlement for private material.",
      });
    }
  }

  if (!actorAddr) {
    throw new AppError("AUTH_FORBIDDEN", {
      message: "Learner wallet address is required to verify entitlement.",
    });
  }

  const decision = await authorizeAccess({ db, material, buyerAddress: actorAddr });

  if (!decision || decision.state === "unavailable" || decision.httpStatus === 503) {
    throw new AppError("SERVICE_UNAVAILABLE", {
      message: "Entitlement verification service is temporarily unavailable.",
      details: { source: decision?.source || "unavailable" },
    });
  }

  if (!decision.allowed) {
    const code = decision.state === "revoked" ? "ENTITLEMENT_REVOKED" : "ENTITLEMENT_NOT_FOUND";
    throw new AppError(code, {
      message: "Active entitlement is required to inspect version diffs for this material.",
      details: { state: decision.state, source: decision.source },
    });
  }

  return {
    authorized: true,
    audienceScope: "learner",
    accessSource: decision.source || "entitled",
  };
}

/**
 * Projects a material snapshot to the allowed fields for the caller's audience
 * scope and normalizes all values canonically.
 */
function projectAndNormalizeSnapshot(snapshot, allowedFields) {
  const projected = {};
  for (const field of allowedFields) {
    if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, field) && snapshot[field] !== undefined) {
      projected[field] = normalizePayload(snapshot[field], {
        sortArrays: true,
        dropUndefined: true,
      });
    }
  }
  return projected;
}

/**
 * Reconstructs contiguous version snapshots `[1 .. currentVersion]` from the
 * current material document and its `material_history` entries.
 *
 * Detects missing versions (history chain gaps) or duplicate conflicting
 * version records deterministically.
 */
export function reconstructMaterialVersionSnapshots({
  material,
  historyEntries = [],
  explicitSnapshots = null,
} = {}) {
  const currentVersion = Number(material?.version || 1);
  if (!Number.isInteger(currentVersion) || currentVersion < 1) {
    throw new AppError("VALIDATION_FIELD", {
      message: "Material has an invalid version number.",
      details: { version: material?.version },
    });
  }

  // Optional fast-path when explicit version snapshots are supplied
  if (explicitSnapshots && typeof explicitSnapshots === "object") {
    const map = new Map();
    if (Array.isArray(explicitSnapshots)) {
      for (const snap of explicitSnapshots) {
        if (snap && Number.isInteger(Number(snap.version))) {
          map.set(Number(snap.version), { ...snap });
        }
      }
    } else {
      for (const [k, snap] of Object.entries(explicitSnapshots)) {
        const v = Number(k);
        if (Number.isInteger(v) && snap) map.set(v, { ...snap });
      }
    }
    return { snapshots: map, currentVersion, changeReasons: new Map() };
  }

  // Deduplicate & index history entries by version
  const byVersion = new Map();
  const changeReasons = new Map();

  for (const entry of historyEntries) {
    if (!entry || typeof entry !== "object") continue;
    const ver = Number(entry.version);
    if (!Number.isInteger(ver) || ver < 2 || ver > currentVersion) continue;

    if (byVersion.has(ver)) {
      const existingCanon = canonicalize(
        normalizePayload(byVersion.get(ver).changes || {}, { dropUndefined: true })
      );
      const incomingCanon = canonicalize(
        normalizePayload(entry.changes || {}, { dropUndefined: true })
      );
      if (existingCanon !== incomingCanon) {
        throw new AppError("CONFLICT_STATE", {
          message: "Conflicting duplicate material_history records detected for the same version.",
          details: { reason: "conflicting_history_version", version: ver },
        });
      }
      continue;
    }

    byVersion.set(ver, entry);
    if (entry.changeReason) {
      changeReasons.set(ver, String(entry.changeReason));
    }
  }

  const snapshots = new Map();
  let cursor = { ...material };
  snapshots.set(currentVersion, { ...cursor });

  // Walk backwards from currentVersion to 1 applying inverse `changes[field].from`
  for (let ver = currentVersion; ver >= 2; ver -= 1) {
    const historyEntry = byVersion.get(ver);
    if (!historyEntry) {
      throw new AppError("CONFLICT_STATE", {
        message: "Material version history has a gap and cannot be deterministically reconstructed.",
        details: {
          reason: "history_chain_gap",
          missingVersion: ver,
          currentVersion,
          recoveryHint:
            "Inspect material_history for missing revision entries or restore the missing history record from backup before retrying diff generation.",
        },
      });
    }

    const previous = { ...cursor, version: ver - 1 };
    const changes = historyEntry.changes || {};
    for (const [field, delta] of Object.entries(changes)) {
      if (delta && typeof delta === "object" && Object.prototype.hasOwnProperty.call(delta, "from")) {
        if (delta.from === undefined) {
          delete previous[field];
        } else {
          previous[field] = delta.from;
        }
      }
    }
    snapshots.set(ver - 1, previous);
    cursor = previous;
  }

  return { snapshots, currentVersion, changeReasons };
}

/**
 * Pure deterministic diff between two projected material version snapshots.
 */
export function computeDeterministicMaterialVersionDiff({
  materialId,
  fromVersion,
  toVersion,
  fromSnapshot,
  toSnapshot,
  audienceScope = "learner",
  changeReasons = [],
} = {}) {
  const allowedFields =
    audienceScope === "learner"
      ? [...LEARNER_VISIBLE_DIFF_FIELDS]
      : [...LEARNER_VISIBLE_DIFF_FIELDS, ...INTERNAL_ONLY_DIFF_FIELDS];
  allowedFields.sort(compareLex);

  const normalizedFrom = projectAndNormalizeSnapshot(fromSnapshot, allowedFields);
  const normalizedTo = projectAndNormalizeSnapshot(toSnapshot, allowedFields);

  const changes = [];
  const unchangedFields = [];
  let highestImpact = DIFF_IMPACT.NONE;

  for (const field of allowedFields) {
    const hasFrom = Object.prototype.hasOwnProperty.call(normalizedFrom, field);
    const hasTo = Object.prototype.hasOwnProperty.call(normalizedTo, field);

    if (!hasFrom && !hasTo) continue;

    if (hasFrom && hasTo && canonicalize(normalizedFrom[field]) === canonicalize(normalizedTo[field])) {
      unchangedFields.push(field);
      continue;
    }

    const changeType = !hasFrom
      ? DIFF_CHANGE_TYPE.ADDED
      : !hasTo
        ? DIFF_CHANGE_TYPE.REMOVED
        : DIFF_CHANGE_TYPE.MODIFIED;

    const impact = FIELD_IMPACT_MAP[field] ?? DIFF_IMPACT.METADATA_UPDATE;
    if (IMPACT_RANK[impact] > IMPACT_RANK[highestImpact]) {
      highestImpact = impact;
    }

    const before = hasFrom ? normalizedFrom[field] : null;
    const after = hasTo ? normalizedTo[field] : null;
    const fieldDigest = sha256Hex(
      canonicalize({ field, changeType, before, after, impact })
    );

    changes.push({
      field,
      changeType,
      before,
      after,
      impact,
      fieldDigest,
    });
  }

  // Count how many sensitive fields changed without revealing their names/values to learners
  let redactedSensitiveChangeCount = 0;
  if (audienceScope === "learner") {
    for (const sensitiveField of INTERNAL_ONLY_DIFF_FIELDS) {
      const a = fromSnapshot?.[sensitiveField];
      const b = toSnapshot?.[sensitiveField];
      const normA = a === undefined ? null : normalizePayload(a, { sortArrays: true, dropUndefined: true });
      const normB = b === undefined ? null : normalizePayload(b, { sortArrays: true, dropUndefined: true });
      if (canonicalize(normA) !== canonicalize(normB)) {
        redactedSensitiveChangeCount += 1;
      }
    }
  }

  const normalizedReasons = [...changeReasons]
    .filter((r) => r && r.reason)
    .sort((a, b) => a.version - b.version)
    .map((r) => ({ version: r.version, reason: String(r.reason).trim() }));

  const isNoop = changes.length === 0;
  const revertedToEquivalentState = isNoop && Math.abs(toVersion - fromVersion) > 1;

  const digestBody = {
    schemaVersion: MATERIAL_VERSION_DIFF_SCHEMA_VERSION,
    materialId: String(materialId),
    audienceScope,
    fromVersion,
    toVersion,
    highestImpact,
    isNoop,
    changes,
  };

  const diffDigest = sha256Hex(canonicalize(digestBody));
  const diffId = `mvd_${diffDigest.slice(0, 24)}`;

  return {
    schemaVersion: MATERIAL_VERSION_DIFF_SCHEMA_VERSION,
    diffId,
    diffDigest,
    materialId: String(materialId),
    audienceScope,
    fromVersion,
    toVersion,
    isNoop,
    revertedToEquivalentState,
    highestImpact,
    changedFieldCount: changes.length,
    changes,
    unchangedFields,
    redactedSensitiveChangeCount,
    changeReasons: normalizedReasons,
  };
}

/**
 * Fetches material + version history with bounded retries, enforces fail-closed
 * learner authorization, reconstructs snapshots, and returns a deterministic
 * version diff.
 */
export async function getLearnerMaterialVersionDiff({
  db,
  materialId,
  fromVersion,
  toVersion = null,
  actor,
  allowReverse = false,
  includeInternalMetadata = false,
  authorizeAccess = defaultAuthorizeMaterialAccess,
  maxRetries = 2,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "getLearnerMaterialVersionDiff requires a valid db handle.",
      details: { field: "db" },
    });
  }
  if (!materialId || typeof materialId !== "string" || !materialId.trim()) {
    throw new AppError("VALIDATION_MISSING_FIELD", {
      message: "materialId is required.",
      details: { field: "materialId" },
    });
  }

  const parsedFrom = Number(fromVersion);
  if (!Number.isInteger(parsedFrom) || parsedFrom < 1) {
    throw new AppError("VALIDATION_FIELD", {
      message: "fromVersion must be a positive integer (>= 1).",
      details: { field: "fromVersion", value: fromVersion },
    });
  }

  const cleanMaterialId = materialId.trim();
  let retriesUsed = 0;

  // 1. Load material with retry on transient DB failures
  const matLoad = await withRetries(
    async () => {
      const col = db.collection(COLLECTIONS.materials);
      let doc = await col.findOne({ _id: cleanMaterialId });
      if (!doc) {
        doc = await col.findOne({ materialId: cleanMaterialId });
      }
      return doc;
    },
    { maxRetries, retryDelayMs, sleep }
  );
  retriesUsed += matLoad.retries;

  const material = matLoad.value;
  if (!material) {
    throw new AppError("NOT_FOUND_MATERIAL", {
      message: "The learning material could not be found.",
      details: { materialId: cleanMaterialId },
    });
  }

  // 2. Fail-closed authorization (retries transient entitlement errors only)
  const authLoad = await withRetries(
    () =>
      authorizeLearnerVersionDiff({
        db,
        material,
        actor,
        includeInternalMetadata,
        authorizeAccess,
      }),
    { maxRetries, retryDelayMs, sleep }
  );
  retriesUsed += authLoad.retries;
  const auth = authLoad.value;

  const currentVersion = Number(material.version || 1);
  const parsedTo = toVersion === null || toVersion === undefined ? currentVersion : Number(toVersion);

  if (!Number.isInteger(parsedTo) || parsedTo < 1) {
    throw new AppError("VALIDATION_FIELD", {
      message: "toVersion must be a positive integer (>= 1).",
      details: { field: "toVersion", value: toVersion },
    });
  }
  if (parsedFrom > currentVersion || parsedTo > currentVersion) {
    throw new AppError("VALIDATION_FIELD", {
      message: "Requested version exceeds the material's current version.",
      details: { fromVersion: parsedFrom, toVersion: parsedTo, currentVersion },
    });
  }
  if (!allowReverse && parsedTo < parsedFrom) {
    throw new AppError("VALIDATION_FIELD", {
      message: "toVersion must be greater than or equal to fromVersion unless allowReverse is enabled.",
      details: { fromVersion: parsedFrom, toVersion: parsedTo },
    });
  }

  // 3. Load history entries with retries
  const histLoad = await withRetries(
    async () => {
      const col = db.collection(COLLECTIONS.materialHistory);
      if (!col || typeof col.find !== "function") return [];
      const cursor = col.find({ materialId: cleanMaterialId });
      if (typeof cursor?.toArray === "function") return cursor.toArray();
      const rows = [];
      for await (const row of cursor) rows.push(row);
      return rows;
    },
    { maxRetries, retryDelayMs, sleep }
  );
  retriesUsed += histLoad.retries;

  const { snapshots, changeReasons } = reconstructMaterialVersionSnapshots({
    material,
    historyEntries: histLoad.value,
  });

  const fromSnapshot = snapshots.get(parsedFrom);
  const toSnapshot = snapshots.get(parsedTo);

  const minV = Math.min(parsedFrom, parsedTo);
  const maxV = Math.max(parsedFrom, parsedTo);
  const spannedReasons = [];
  for (let v = minV + 1; v <= maxV; v += 1) {
    if (changeReasons.has(v)) {
      spannedReasons.push({ version: v, reason: changeReasons.get(v) });
    }
  }

  const diff = computeDeterministicMaterialVersionDiff({
    materialId: cleanMaterialId,
    fromVersion: parsedFrom,
    toVersion: parsedTo,
    fromSnapshot,
    toSnapshot,
    audienceScope: auth.audienceScope,
    changeReasons: spannedReasons,
  });

  const timestamp = now() instanceof Date ? now().toISOString() : new Date(now()).toISOString();

  const result = {
    ...diff,
    currentVersion,
    accessSource: auth.accessSource,
    retriesUsed,
    generatedAt: timestamp,
  };

  if (typeof auditSink === "function") {
    await auditSink({
      action: "material.version_diff_accessed",
      materialId: cleanMaterialId,
      actor: typeof actor === "string" ? actor : actor.walletAddress || actor.address || actor.id,
      audienceScope: auth.audienceScope,
      fromVersion: parsedFrom,
      toVersion: parsedTo,
      diffId: diff.diffId,
      diffDigest: diff.diffDigest,
      timestamp,
    });
  }

  return result;
}
