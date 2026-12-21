/**
 * Deterministic restore verification for learner entitlement history (Issue #1197).
 *
 * Complements point-in-time snapshot checks in `src/lib/ops/restoreVerification.js`
 * by verifying the full chronological entitlement history for learners across
 * restored `purchases`, `refunds`, `entitlement_cache`, and `entitlement_history`
 * (or `audit_ledger`) records.
 *
 * Design guarantees:
 * - Deterministic & canonical: produces byte-stable per-learner digests and an
 *   overall `historyDigest` / `verificationId` invariant to cursor order, JSON
 *   key order, timestamp formatting, or duplicate replay deliveries.
 * - Fail-closed authorization: only authorized operators/auditors/admins/system
 *   actors may run restore verification or roll back verification checkpoints.
 * - Retry-resilient & idempotent: transient storage read/write errors are retried
 *   with bounded backoff; re-running with the same `idempotencyKey` returns the
 *   existing checkpoint without duplicating records.
 * - Non-destructive & rollback-capable: never mutates immutable entitlement
 *   history; produces explicit repair plans and supports rolling back a restore
 *   verification checkpoint prior to cutover.
 */

import crypto from "node:crypto";
import { canonicalize } from "../canonical.js";
import { AppError } from "../errors/AppError.js";
import { COLLECTIONS } from "../backend/schemaContracts.js";

export const ENTITLEMENT_HISTORY_RESTORE_SCHEMA_VERSION = "entitlement-history-restore-v1";

export const ENTITLEMENT_HISTORY_EVENT_TYPES = Object.freeze({
  GRANTED: "granted",
  PROVISIONAL: "provisional",
  FINALIZED: "finalized",
  REVOKED: "revoked",
  REFUNDED: "refunded",
  DISPUTED: "disputed",
  EXPIRED: "expired",
  RESTORED: "restored",
});

export const ENTITLEMENT_HISTORY_VIOLATION_CODES = Object.freeze({
  MALFORMED_HISTORY_RECORD: "malformed_history_record",
  ORPHAN_REVOCATION: "orphan_revocation",
  TIMELINE_OUT_OF_ORDER: "timeline_out_of_order",
  HISTORY_SEQUENCE_GAP: "history_sequence_gap",
  DUPLICATE_CONFLICTING_SEQUENCE: "duplicate_conflicting_sequence",
  ACTIVE_AFTER_TERMINAL_REVOCATION: "active_after_terminal_revocation",
  MISSING_ACTIVE_ENTITLEMENT: "missing_active_entitlement",
  HISTORY_BASELINE_DIGEST_MISMATCH: "history_baseline_digest_mismatch",
  LEARNER_DIGEST_MISMATCH: "learner_digest_mismatch",
  MISSING_LEARNER_HISTORY: "missing_learner_history",
});

export const DEFAULT_VERIFIER_ROLES = Object.freeze(["admin", "operator", "auditor", "system"]);
export const DEFAULT_ROLLBACK_ROLES = Object.freeze(["admin", "operator"]);

export const ACTIVE_PURCHASE_STATUSES = Object.freeze(["confirmed", "settled", "completed"]);
export const TERMINAL_REFUND_STATUSES = Object.freeze(["settled", "completed", "refunded"]);
export const REVOKING_SETTLEMENT_STATES = Object.freeze(["Refunded", "Disputed", "Expired"]);

const EVENT_TYPE_ORDER = Object.freeze({
  provisional: 10,
  granted: 20,
  finalized: 30,
  restored: 35,
  disputed: 40,
  expired: 50,
  refunded: 60,
  revoked: 70,
});

const TERMINAL_REVOCATION_EVENTS = new Set([
  ENTITLEMENT_HISTORY_EVENT_TYPES.REVOKED,
  ENTITLEMENT_HISTORY_EVENT_TYPES.REFUNDED,
  ENTITLEMENT_HISTORY_EVENT_TYPES.EXPIRED,
]);

const GRANT_EVENTS = new Set([
  ENTITLEMENT_HISTORY_EVENT_TYPES.GRANTED,
  ENTITLEMENT_HISTORY_EVENT_TYPES.PROVISIONAL,
  ENTITLEMENT_HISTORY_EVENT_TYPES.FINALIZED,
  ENTITLEMENT_HISTORY_EVENT_TYPES.RESTORED,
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
  if (value === null || value === undefined) return "";
  return String(value).trim().toLowerCase();
}

function normalizeMaterialId(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function parseIsoTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/**
 * Fail-closed authorization for entitlement history restore verification and
 * checkpoint rollback operations.
 */
export function authorizeEntitlementHistoryRestore({
  actor,
  action = "verify",
  authorizedRoles = action === "rollback" ? DEFAULT_ROLLBACK_ROLES : DEFAULT_VERIFIER_ROLES,
  authorize,
} = {}) {
  if (!actor || (typeof actor === "object" && !actor.role && !actor.id && !actor.address)) {
    throw new AppError("AUTH_UNAUTHENTICATED", {
      message: "Authentication is required for entitlement history restore verification.",
      details: { action },
    });
  }

  if (typeof authorize === "function") {
    const allowed = authorize({ actor, action });
    if (!allowed) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Actor is not authorized for entitlement history restore verification.",
        details: { action },
      });
    }
    return { authorized: true, role: typeof actor === "string" ? actor : actor.role ?? "custom" };
  }

  const role = String(typeof actor === "string" ? actor : actor.role || "").trim().toLowerCase();
  if (!role || !authorizedRoles.includes(role)) {
    throw new AppError("AUTH_FORBIDDEN", {
      message: "Insufficient role for entitlement history restore verification.",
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

async function readCollectionDocs(db, collectionName, query = {}) {
  if (!db || typeof db.collection !== "function") return [];
  const col = db.collection(collectionName);
  if (!col || typeof col.find !== "function") return [];
  const cursor = col.find(query);
  if (typeof cursor?.toArray === "function") {
    return cursor.toArray();
  }
  const docs = [];
  for await (const doc of cursor) {
    docs.push(doc);
  }
  return docs;
}

/**
 * Normalizes raw entitlement history events from explicit history entries,
 * purchases, and refunds into canonical timeline records.
 *
 * Returns `{ events, malformed }` so corrupted rows are reported deterministically
 * rather than silently skipped or crashing the full verification pass.
 */
export function normalizeEntitlementHistorySources({
  purchases = [],
  refunds = [],
  historyEvents = [],
  learnerFilter = null,
} = {}) {
  const targetLearner = learnerFilter ? normalizeWallet(learnerFilter) : null;
  const malformed = [];
  const rawNormalized = [];

  // 1. Explicit entitlement history events (if collection/feed exists)
  for (let i = 0; i < historyEvents.length; i += 1) {
    const row = historyEvents[i];
    if (!row || typeof row !== "object") {
      malformed.push({
        source: "entitlement_history",
        index: i,
        reason: "non_object_record",
      });
      continue;
    }

    const buyerAddress = normalizeWallet(row.buyerAddress ?? row.walletAddress ?? row.learnerAddress);
    const materialId = normalizeMaterialId(row.materialId);
    const eventType = String(row.eventType ?? row.type ?? row.state ?? "").trim().toLowerCase();
    const effectiveAt = parseIsoTimestamp(row.effectiveAt ?? row.occurredAt ?? row.timestamp ?? row.createdAt);

    if (targetLearner && buyerAddress && buyerAddress !== targetLearner) continue;

    if (!buyerAddress || !materialId || !effectiveAt || !(eventType in EVENT_TYPE_ORDER)) {
      malformed.push({
        source: "entitlement_history",
        recordId: row._id != null ? String(row._id) : row.eventId ?? `idx:${i}`,
        buyerAddress: buyerAddress || null,
        materialId: materialId || null,
        eventType: eventType || null,
        reason: !buyerAddress
          ? "missing_buyer_address"
          : !materialId
            ? "missing_material_id"
            : !effectiveAt
              ? "invalid_timestamp"
              : "unknown_event_type",
      });
      continue;
    }

    const sequence = row.sequence !== undefined && row.sequence !== null ? Number(row.sequence) : null;
    if (sequence !== null && (!Number.isInteger(sequence) || sequence < 0)) {
      malformed.push({
        source: "entitlement_history",
        recordId: row._id != null ? String(row._id) : row.eventId ?? `idx:${i}`,
        buyerAddress,
        materialId,
        reason: "invalid_sequence",
      });
      continue;
    }

    rawNormalized.push({
      buyerAddress,
      materialId,
      eventType,
      effectiveAt,
      source: String(row.source || "entitlement_history").trim().toLowerCase(),
      purchaseId: row.purchaseId != null ? String(row.purchaseId).trim() : null,
      refundId: row.refundId != null ? String(row.refundId).trim() : null,
      sequence,
      reason: row.reason != null ? String(row.reason).trim() : null,
      eventId: String(
        row.eventId ??
          row._id ??
          `hist:${buyerAddress}:${materialId}:${eventType}:${effectiveAt}`
      ).trim(),
    });
  }

  // 2. Synthesize canonical events from `purchases` (backward-compatible with repos
  //    that only persist purchases + refunds + entitlement_cache).
  for (let i = 0; i < purchases.length; i += 1) {
    const purchase = purchases[i];
    if (!purchase || typeof purchase !== "object") {
      malformed.push({ source: "purchases", index: i, reason: "non_object_record" });
      continue;
    }

    const buyerAddress = normalizeWallet(purchase.buyerAddress ?? purchase.walletAddress);
    const materialId = normalizeMaterialId(purchase.materialId);
    if (targetLearner && buyerAddress && buyerAddress !== targetLearner) continue;

    const status = String(purchase.status || "").trim().toLowerCase();
    const isActiveStatus = ACTIVE_PURCHASE_STATUSES.includes(status);
    const purchaseId = String(purchase.purchaseId ?? purchase._id ?? "").trim() || null;
    const grantedAt = parseIsoTimestamp(
      purchase.purchasedAt ?? purchase.confirmedAt ?? purchase.createdAt ?? purchase.updatedAt
    );

    if (!buyerAddress || !materialId) {
      malformed.push({
        source: "purchases",
        recordId: purchaseId ?? `idx:${i}`,
        buyerAddress: buyerAddress || null,
        materialId: materialId || null,
        reason: !buyerAddress ? "missing_buyer_address" : "missing_material_id",
      });
      continue;
    }

    if (isActiveStatus) {
      if (!grantedAt) {
        malformed.push({
          source: "purchases",
          recordId: purchaseId ?? `idx:${i}`,
          buyerAddress,
          materialId,
          reason: "invalid_timestamp",
        });
        continue;
      }

      rawNormalized.push({
        buyerAddress,
        materialId,
        eventType: ENTITLEMENT_HISTORY_EVENT_TYPES.GRANTED,
        effectiveAt: grantedAt,
        source: "purchases",
        purchaseId,
        refundId: null,
        sequence: null,
        reason: status,
        eventId: `purchase:${purchaseId ?? `${buyerAddress}:${materialId}:${grantedAt}`}`,
      });
    }

    const settlementState = purchase.settlementState ? String(purchase.settlementState).trim() : null;
    if (settlementState && REVOKING_SETTLEMENT_STATES.includes(settlementState)) {
      const revokedAt = parseIsoTimestamp(
        purchase.revokedAt ?? purchase.refundedAt ?? purchase.updatedAt ?? purchase.purchasedAt ?? purchase.createdAt
      );
      if (!revokedAt) {
        malformed.push({
          source: "purchases",
          recordId: purchaseId ?? `idx:${i}`,
          buyerAddress,
          materialId,
          reason: "invalid_revocation_timestamp",
        });
        continue;
      }

      const mappedType =
        settlementState === "Refunded"
          ? ENTITLEMENT_HISTORY_EVENT_TYPES.REFUNDED
          : settlementState === "Expired"
            ? ENTITLEMENT_HISTORY_EVENT_TYPES.EXPIRED
            : ENTITLEMENT_HISTORY_EVENT_TYPES.DISPUTED;

      rawNormalized.push({
        buyerAddress,
        materialId,
        eventType: mappedType,
        effectiveAt: revokedAt,
        source: "purchases.settlement",
        purchaseId,
        refundId: null,
        sequence: null,
        reason: settlementState.toLowerCase(),
        eventId: `settlement:${purchaseId ?? `${buyerAddress}:${materialId}`}:${mappedType}`,
      });
    }
  }

  // 3. Synthesize canonical revocation events from settled `refunds`
  for (let i = 0; i < refunds.length; i += 1) {
    const refund = refunds[i];
    if (!refund || typeof refund !== "object") {
      malformed.push({ source: "refunds", index: i, reason: "non_object_record" });
      continue;
    }

    const status = String(refund.status || "").trim().toLowerCase();
    if (!TERMINAL_REFUND_STATUSES.includes(status)) continue;

    const buyerAddress = normalizeWallet(refund.buyerAddress ?? refund.walletAddress);
    const materialId = normalizeMaterialId(refund.materialId);
    if (targetLearner && buyerAddress && buyerAddress !== targetLearner) continue;

    const refundId = String(refund.refundId ?? refund._id ?? "").trim() || null;
    const refundedAt = parseIsoTimestamp(refund.settledAt ?? refund.updatedAt ?? refund.createdAt);

    if (!buyerAddress || !materialId || !refundedAt) {
      malformed.push({
        source: "refunds",
        recordId: refundId ?? `idx:${i}`,
        buyerAddress: buyerAddress || null,
        materialId: materialId || null,
        reason: !buyerAddress
          ? "missing_buyer_address"
          : !materialId
            ? "missing_material_id"
            : "invalid_timestamp",
      });
      continue;
    }

    rawNormalized.push({
      buyerAddress,
      materialId,
      eventType: ENTITLEMENT_HISTORY_EVENT_TYPES.REFUNDED,
      effectiveAt: refundedAt,
      source: "refunds",
      purchaseId: refund.purchaseId != null ? String(refund.purchaseId).trim() : null,
      refundId,
      sequence: null,
      reason: refund.reason != null ? String(refund.reason).trim() : "refund_settled",
      eventId: `refund:${refundId ?? `${buyerAddress}:${materialId}:${refundedAt}`}`,
    });
  }

  // Deduplicate exact canonical events & sort deterministically
  const seen = new Set();
  const deduped = [];
  for (const event of rawNormalized) {
    const key = canonicalize(event);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ event, key });
  }

  deduped.sort((a, b) => {
    const buyerCmp = compareLex(a.event.buyerAddress, b.event.buyerAddress);
    if (buyerCmp !== 0) return buyerCmp;
    const matCmp = compareLex(a.event.materialId, b.event.materialId);
    if (matCmp !== 0) return matCmp;
    const tsCmp = compareLex(a.event.effectiveAt, b.event.effectiveAt);
    if (tsCmp !== 0) return tsCmp;
    const orderCmp = (EVENT_TYPE_ORDER[a.event.eventType] ?? 99) - (EVENT_TYPE_ORDER[b.event.eventType] ?? 99);
    if (orderCmp !== 0) return orderCmp;
    const seqA = a.event.sequence ?? Number.MAX_SAFE_INTEGER;
    const seqB = b.event.sequence ?? Number.MAX_SAFE_INTEGER;
    if (seqA !== seqB) return seqA - seqB;
    const idCmp = compareLex(a.event.eventId, b.event.eventId);
    if (idCmp !== 0) return idCmp;
    return compareLex(a.key, b.key);
  });

  malformed.sort((a, b) => compareLex(canonicalize(a), canonicalize(b)));

  return {
    events: deduped.map((item) => item.event),
    malformed,
  };
}

/**
 * Computes deterministic per-learner digests and an aggregate history digest
 * over normalized entitlement history events.
 */
export function computeEntitlementHistoryDigest(events = []) {
  const byLearner = new Map();
  for (const event of events) {
    const list = byLearner.get(event.buyerAddress) || [];
    list.push(event);
    byLearner.set(event.buyerAddress, list);
  }

  const learnerAddresses = [...byLearner.keys()].sort(compareLex);
  const learnerDigests = {};
  const learnerEntries = [];

  for (const buyerAddress of learnerAddresses) {
    const learnerEvents = byLearner.get(buyerAddress);
    const learnerPayload = {
      schemaVersion: ENTITLEMENT_HISTORY_RESTORE_SCHEMA_VERSION,
      buyerAddress,
      eventCount: learnerEvents.length,
      events: learnerEvents,
    };
    const digest = sha256Hex(canonicalize(learnerPayload));
    learnerDigests[buyerAddress] = {
      digest,
      eventCount: learnerEvents.length,
      materialCount: new Set(learnerEvents.map((e) => e.materialId)).size,
    };
    learnerEntries.push({ buyerAddress, digest, eventCount: learnerEvents.length });
  }

  const aggregatePayload = {
    schemaVersion: ENTITLEMENT_HISTORY_RESTORE_SCHEMA_VERSION,
    learnerCount: learnerEntries.length,
    totalEvents: events.length,
    learners: learnerEntries,
  };

  const historyDigest = sha256Hex(canonicalize(aggregatePayload));
  const verificationId = `ehrv_${historyDigest.slice(0, 24)}`;

  return {
    schemaVersion: ENTITLEMENT_HISTORY_RESTORE_SCHEMA_VERSION,
    verificationId,
    historyDigest,
    learnerCount: learnerEntries.length,
    totalEvents: events.length,
    learnerDigests,
  };
}

/**
 * Evaluates chronological, sequence, cache-consistency, and baseline invariants
 * across normalized entitlement history events.
 */
export function evaluateEntitlementHistoryInvariants({
  events = [],
  malformed = [],
  cacheEntries = [],
  baselineDigest = null,
  expectedLearnerDigests = null,
  learnerFilter = null,
} = {}) {
  const targetLearner = learnerFilter ? normalizeWallet(learnerFilter) : null;
  const violations = [];

  // 1. Report malformed records first
  for (const bad of malformed) {
    violations.push({
      code: ENTITLEMENT_HISTORY_VIOLATION_CODES.MALFORMED_HISTORY_RECORD,
      ...bad,
    });
  }

  // Group events by `(buyerAddress, materialId)`
  const byPair = new Map();
  for (const event of events) {
    const key = `${event.buyerAddress}::${event.materialId}`;
    const list = byPair.get(key) || [];
    list.push(event);
    byPair.set(key, list);
  }

  // Build normalized cache map
  const cacheByPair = new Map();
  for (const cached of cacheEntries) {
    if (!cached || typeof cached !== "object") continue;
    const buyerAddress = normalizeWallet(cached.buyerAddress ?? cached.walletAddress);
    const materialId = normalizeMaterialId(cached.materialId);
    if (!buyerAddress || !materialId) continue;
    if (targetLearner && buyerAddress !== targetLearner) continue;
    cacheByPair.set(`${buyerAddress}::${materialId}`, {
      buyerAddress,
      materialId,
      active: cached.active !== false && String(cached.state || "").toLowerCase() !== "revoked",
      state: cached.state ? String(cached.state).toLowerCase() : cached.active === false ? "revoked" : "finalized",
    });
  }

  const pairKeys = [...byPair.keys()].sort(compareLex);
  const expectedActivePairs = new Set();
  const terminallyRevokedPairs = new Set();

  for (const pairKey of pairKeys) {
    const pairEvents = byPair.get(pairKey);
    const { buyerAddress, materialId } = pairEvents[0];

    // Check explicit sequence continuity (if sequenced events exist for this pair)
    const sequenced = pairEvents.filter((e) => e.sequence !== null);
    if (sequenced.length > 0) {
      const seenSeq = new Map();
      const sortedSeq = [...sequenced].sort((a, b) => a.sequence - b.sequence);
      for (const item of sortedSeq) {
        if (seenSeq.has(item.sequence)) {
          violations.push({
            code: ENTITLEMENT_HISTORY_VIOLATION_CODES.DUPLICATE_CONFLICTING_SEQUENCE,
            buyerAddress,
            materialId,
            sequence: item.sequence,
            eventIds: [seenSeq.get(item.sequence), item.eventId].sort(compareLex),
          });
        } else {
          seenSeq.set(item.sequence, item.eventId);
        }
      }
      const uniqueSeqs = [...seenSeq.keys()].sort((a, b) => a - b);
      for (let idx = 0; idx < uniqueSeqs.length; idx += 1) {
        if (uniqueSeqs[idx] !== idx) {
          violations.push({
            code: ENTITLEMENT_HISTORY_VIOLATION_CODES.HISTORY_SEQUENCE_GAP,
            buyerAddress,
            materialId,
            expectedSequence: idx,
            actualSequence: uniqueSeqs[idx],
          });
          break;
        }
      }
    }

    const grantEvents = pairEvents.filter((e) => GRANT_EVENTS.has(e.eventType));
    const revokeEvents = pairEvents.filter((e) => TERMINAL_REVOCATION_EVENTS.has(e.eventType));

    // Orphan revocation check: a learner cannot be refunded/revoked without a grant
    if (revokeEvents.length > 0 && grantEvents.length === 0) {
      violations.push({
        code: ENTITLEMENT_HISTORY_VIOLATION_CODES.ORPHAN_REVOCATION,
        buyerAddress,
        materialId,
        revocationEventId: revokeEvents[0].eventId,
        revocationType: revokeEvents[0].eventType,
      });
    }

    // Timeline ordering check: earliest revocation must not precede earliest grant
    if (grantEvents.length > 0 && revokeEvents.length > 0) {
      const earliestGrant = grantEvents[0];
      const earliestRevoke = revokeEvents[0];
      if (earliestRevoke.effectiveAt < earliestGrant.effectiveAt) {
        violations.push({
          code: ENTITLEMENT_HISTORY_VIOLATION_CODES.TIMELINE_OUT_OF_ORDER,
          buyerAddress,
          materialId,
          grantEffectiveAt: earliestGrant.effectiveAt,
          revocationEffectiveAt: earliestRevoke.effectiveAt,
          revocationEventId: earliestRevoke.eventId,
        });
      }
    }

    // Determine final expected state from chronologically last decisive event
    const lastEvent = pairEvents[pairEvents.length - 1];
    const hasRestoredAfterRevoke =
      lastEvent.eventType === ENTITLEMENT_HISTORY_EVENT_TYPES.RESTORED;
    if (revokeEvents.length > 0 && !hasRestoredAfterRevoke) {
      terminallyRevokedPairs.add(pairKey);
    } else if (grantEvents.length > 0) {
      expectedActivePairs.add(pairKey);
    }
  }

  // Compare derived historical end-state against restored `entitlement_cache`
  for (const pairKey of [...terminallyRevokedPairs].sort(compareLex)) {
    const cached = cacheByPair.get(pairKey);
    if (cached && cached.active) {
      violations.push({
        code: ENTITLEMENT_HISTORY_VIOLATION_CODES.ACTIVE_AFTER_TERMINAL_REVOCATION,
        buyerAddress: cached.buyerAddress,
        materialId: cached.materialId,
        cachedState: cached.state,
      });
    }
  }

  for (const pairKey of [...expectedActivePairs].sort(compareLex)) {
    const cached = cacheByPair.get(pairKey);
    if (!cached || !cached.active) {
      const [buyerAddress, materialId] = pairKey.split("::");
      violations.push({
        code: ENTITLEMENT_HISTORY_VIOLATION_CODES.MISSING_ACTIVE_ENTITLEMENT,
        buyerAddress,
        materialId,
        cachedState: cached ? cached.state : "missing",
      });
    }
  }

  const digestSummary = computeEntitlementHistoryDigest(events);

  if (baselineDigest && digestSummary.historyDigest !== baselineDigest) {
    violations.push({
      code: ENTITLEMENT_HISTORY_VIOLATION_CODES.HISTORY_BASELINE_DIGEST_MISMATCH,
      expectedDigest: baselineDigest,
      actualDigest: digestSummary.historyDigest,
    });
  }

  if (expectedLearnerDigests && typeof expectedLearnerDigests === "object") {
    const expectedLearners = Object.keys(expectedLearnerDigests).map(normalizeWallet).sort(compareLex);
    for (const learner of expectedLearners) {
      if (targetLearner && learner !== targetLearner) continue;
      const expected = expectedLearnerDigests[learner];
      const expectedHash = typeof expected === "string" ? expected : expected?.digest;
      const actual = digestSummary.learnerDigests[learner];
      if (!actual) {
        violations.push({
          code: ENTITLEMENT_HISTORY_VIOLATION_CODES.MISSING_LEARNER_HISTORY,
          buyerAddress: learner,
          expectedDigest: expectedHash,
        });
      } else if (expectedHash && actual.digest !== expectedHash) {
        violations.push({
          code: ENTITLEMENT_HISTORY_VIOLATION_CODES.LEARNER_DIGEST_MISMATCH,
          buyerAddress: learner,
          expectedDigest: expectedHash,
          actualDigest: actual.digest,
        });
      }
    }
  }

  // Deterministic ordering of all violations
  violations.sort((a, b) => compareLex(canonicalize(a), canonicalize(b)));

  return {
    ok: violations.length === 0,
    digestSummary,
    expectedActiveCount: expectedActivePairs.size,
    terminallyRevokedCount: terminallyRevokedPairs.size,
    violationCount: violations.length,
    violations,
  };
}

/**
 * Generates explicit, non-destructive recovery and rollback guidance for every
 * violation class discovered during restore verification.
 */
export function buildEntitlementHistoryRepairPlan(violations = []) {
  const codes = new Set(violations.map((v) => v.code));
  const steps = [];

  if (
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.ACTIVE_AFTER_TERMINAL_REVOCATION) ||
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.MISSING_ACTIVE_ENTITLEMENT)
  ) {
    steps.push({
      code: "rebuild_entitlement_cache",
      severity: codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.ACTIVE_AFTER_TERMINAL_REVOCATION)
        ? "critical"
        : "high",
      destructive: true,
      autoRepairable: true,
      description:
        "Restored entitlement_cache disagrees with learner entitlement history. Rebuild cache from authoritative purchases and refunds, then re-verify.",
      command: "node scripts/rebuild-entitlement-cache.mjs --rebuild",
    });
  }

  if (
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.HISTORY_BASELINE_DIGEST_MISMATCH) ||
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.LEARNER_DIGEST_MISMATCH) ||
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.MISSING_LEARNER_HISTORY)
  ) {
    steps.push({
      code: "halt_cutover_and_re_restore_snapshot",
      severity: "critical",
      destructive: false,
      autoRepairable: false,
      description:
        "Restored learner entitlement history digest does not match pre-backup baseline. Halt cutover, preserve evidence, and re-restore from an earlier verified backup snapshot.",
      command: "node scripts/verify-backup.mjs && node scripts/verify-restore.mjs",
    });
  }

  if (
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.ORPHAN_REVOCATION) ||
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.TIMELINE_OUT_OF_ORDER) ||
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.HISTORY_SEQUENCE_GAP) ||
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.DUPLICATE_CONFLICTING_SEQUENCE) ||
    codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.MALFORMED_HISTORY_RECORD)
  ) {
    steps.push({
      code: "quarantine_restore_and_audit_history",
      severity: "critical",
      destructive: false,
      autoRepairable: false,
      description:
        "Do NOT auto-mutate entitlement history records. Quarantine the restored target DB, inspect purchases/refunds/entitlement_history around the offending learner, and replay from verified on-chain events if needed.",
      command: "node scripts/run-stellar-indexer.mjs --dry-run",
    });
  }

  return steps;
}

const CHECKPOINT_COLLECTION = "restore_verification_checkpoints";

/**
 * Runs deterministic restore verification for learner entitlement history.
 *
 * Covers normal, failure, retry (transient read retries + idempotent checkpoint
 * reuse), and fail-closed authorization paths.
 */
export async function verifyLearnerEntitlementHistoryRestore({
  db,
  actor,
  authorize,
  learnerAddress = null,
  baselineDigest = null,
  expectedLearnerDigests = null,
  historyCollection = "entitlement_history",
  idempotencyKey = null,
  persistCheckpoint = false,
  maxRetries = 2,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const auth = authorizeEntitlementHistoryRestore({ actor, action: "verify", authorize });

  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "verifyLearnerEntitlementHistoryRestore requires a valid db handle.",
      details: { field: "db" },
    });
  }

  const actorId = typeof actor === "string" ? actor : actor.id || actor.address || auth.role;
  const checkpointsCol = db.collection(CHECKPOINT_COLLECTION);

  // Idempotent retry path: if an identical idempotencyKey already completed a
  // checkpoint, return the stored deterministic result without re-writing.
  if (idempotencyKey && persistCheckpoint && typeof checkpointsCol?.findOne === "function") {
    const existing = await checkpointsCol.findOne({
      idempotencyKey,
      kind: "entitlement_history_restore",
      rolledBackAt: null,
    });
    if (existing) {
      return {
        ...existing.report,
        idempotentReplay: true,
        checkpointId: existing.checkpointId,
      };
    }
  }

  let retriesUsed = 0;

  const loaded = await withRetries(
    async () => {
      const [purchases, refunds, cacheEntries, historyEvents] = await Promise.all([
        readCollectionDocs(db, COLLECTIONS.purchases),
        readCollectionDocs(db, COLLECTIONS.refunds),
        readCollectionDocs(db, COLLECTIONS.entitlementCache),
        readCollectionDocs(db, historyCollection),
      ]);
      return { purchases, refunds, cacheEntries, historyEvents };
    },
    { maxRetries, retryDelayMs, sleep }
  );
  retriesUsed += loaded.retries;

  const { events, malformed } = normalizeEntitlementHistorySources({
    purchases: loaded.value.purchases,
    refunds: loaded.value.refunds,
    historyEvents: loaded.value.historyEvents,
    learnerFilter: learnerAddress,
  });

  const evaluation = evaluateEntitlementHistoryInvariants({
    events,
    malformed,
    cacheEntries: loaded.value.cacheEntries,
    baselineDigest,
    expectedLearnerDigests,
    learnerFilter: learnerAddress,
  });

  const repairPlan = buildEntitlementHistoryRepairPlan(evaluation.violations);
  const timestamp = now() instanceof Date ? now().toISOString() : new Date(now()).toISOString();

  const report = {
    schemaVersion: ENTITLEMENT_HISTORY_RESTORE_SCHEMA_VERSION,
    ok: evaluation.ok,
    promotionAllowed: evaluation.ok,
    verificationId: evaluation.digestSummary.verificationId,
    historyDigest: evaluation.digestSummary.historyDigest,
    learnerCount: evaluation.digestSummary.learnerCount,
    totalEvents: evaluation.digestSummary.totalEvents,
    expectedActiveCount: evaluation.expectedActiveCount,
    terminallyRevokedCount: evaluation.terminallyRevokedCount,
    learnerDigests: evaluation.digestSummary.learnerDigests,
    violationCount: evaluation.violationCount,
    violations: evaluation.violations,
    repairPlan,
    retriesUsed,
    verifiedAt: timestamp,
    verifiedBy: actorId,
    idempotentReplay: false,
    checkpointId: null,
  };

  if (persistCheckpoint && typeof checkpointsCol?.insertOne === "function") {
    const checkpointId = idempotencyKey
      ? `chk_${sha256Hex(`${idempotencyKey}:${report.historyDigest}`).slice(0, 20)}`
      : `chk_${report.historyDigest.slice(0, 20)}`;

    const writeRes = await withRetries(
      async () => {
        await checkpointsCol.insertOne({
          checkpointId,
          idempotencyKey: idempotencyKey || null,
          kind: "entitlement_history_restore",
          verificationId: report.verificationId,
          historyDigest: report.historyDigest,
          ok: report.ok,
          actor: actorId,
          report: { ...report, checkpointId },
          createdAt: timestamp,
          rolledBackAt: null,
          rolledBackBy: null,
          rollbackReason: null,
        });
        return checkpointId;
      },
      { maxRetries, retryDelayMs, sleep }
    );
    retriesUsed += writeRes.retries;
    report.retriesUsed = retriesUsed;
    report.checkpointId = checkpointId;
  }

  if (typeof auditSink === "function") {
    await auditSink({
      action: "restore.entitlement_history_verified",
      actor: actorId,
      verificationId: report.verificationId,
      historyDigest: report.historyDigest,
      ok: report.ok,
      violationCount: report.violationCount,
      retriesUsed: report.retriesUsed,
      checkpointId: report.checkpointId,
      timestamp,
    });
  }

  return report;
}

/**
 * Rolls back (invalidates) a persisted restore verification checkpoint prior to
 * cutover (e.g., if a downstream smoke test fails after verification passed).
 * Admin/operator only. Idempotent if the checkpoint is already rolled back.
 */
export async function rollbackEntitlementHistoryVerificationCheckpoint({
  db,
  checkpointId,
  actor,
  reason = "operator_cutover_aborted",
  authorize,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const auth = authorizeEntitlementHistoryRestore({ actor, action: "rollback", authorize });

  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "rollbackEntitlementHistoryVerificationCheckpoint requires a valid db handle.",
      details: { field: "db" },
    });
  }
  if (!checkpointId || typeof checkpointId !== "string") {
    throw new AppError("VALIDATION_MISSING_FIELD", {
      message: "checkpointId is required to roll back a restore verification checkpoint.",
      details: { field: "checkpointId" },
    });
  }

  const actorId = typeof actor === "string" ? actor : actor.id || actor.address || auth.role;
  const col = db.collection(CHECKPOINT_COLLECTION);
  const existing = await col.findOne({ checkpointId, kind: "entitlement_history_restore" });

  if (!existing) {
    throw new AppError("NOT_FOUND", {
      message: "Restore verification checkpoint not found.",
      details: { checkpointId },
    });
  }

  if (existing.rolledBackAt) {
    return {
      ok: true,
      idempotent: true,
      checkpointId,
      rolledBackAt: existing.rolledBackAt,
      rolledBackBy: existing.rolledBackBy,
      rollbackReason: existing.rollbackReason,
    };
  }

  const timestamp = now() instanceof Date ? now().toISOString() : new Date(now()).toISOString();
  await col.updateOne(
    { checkpointId, kind: "entitlement_history_restore" },
    {
      $set: {
        rolledBackAt: timestamp,
        rolledBackBy: actorId,
        rollbackReason: String(reason || "operator_cutover_aborted"),
      },
    }
  );

  if (typeof auditSink === "function") {
    await auditSink({
      action: "restore.entitlement_history_checkpoint_rolled_back",
      actor: actorId,
      checkpointId,
      reason,
      timestamp,
    });
  }

  return {
    ok: true,
    idempotent: false,
    checkpointId,
    rolledBackAt: timestamp,
    rolledBackBy: actorId,
    rollbackReason: String(reason || "operator_cutover_aborted"),
  };
}
