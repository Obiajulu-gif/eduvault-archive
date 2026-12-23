/**
 * Signed course-download audit receipts (#1202).
 *
 * Complements `download_access_log` (`src/lib/downloads/accessLog.js`) by
 * producing portable, tamper-evident HMAC-SHA256 receipts for course and
 * material download decisions. A receipt can be handed to a learner, course
 * creator, or external auditor and verified offline against the receipt keyring
 * without exposing raw capability tokens or signed storage URLs.
 *
 * Key configuration:
 *   DOWNLOAD_RECEIPT_KEYS             "kid1:<base64 secret>,kid2:<base64 secret>"
 *   DOWNLOAD_RECEIPT_ACTIVE_KEY_ID    kid used to sign new receipts
 *   DOWNLOAD_RECEIPT_REVOKED_KEY_IDS  optional comma-separated revoked kids
 *
 * Failure & retry behavior:
 *   - Missing, malformed, weak (<32 bytes), or revoked signing keys fail closed.
 *   - Persistence retries transient errors up to `maxRetries` before failing.
 *   - Retrying issuance with the same `downloadId` and matching event metadata
 *     is idempotent and returns the existing receipt; conflicting payloads for
 *     the same `downloadId` are rejected with CONFLICT_STATE.
 *   - Compromised keys can be revoked and affected receipts reissued via
 *     `revokeAndReissue`, preserving the prior receipt id for audit continuity.
 */

import crypto from "node:crypto";

export const DOWNLOAD_AUDIT_RECEIPT_VERSION = "download-audit-receipt.v1";
export const DOWNLOAD_AUDIT_RECEIPT_ALGORITHM = "HMAC-SHA256";
export const DOWNLOAD_AUDIT_RECEIPTS_COLLECTION = "download_audit_receipts";
export const MIN_RECEIPT_KEY_BYTES = 32;

export const ALLOWED_DOWNLOAD_OUTCOMES = Object.freeze([
  "granted",
  "denied",
  "partial",
]);

const PRIVILEGED_ROLES = new Set(["admin", "auditor", "system"]);

function createReceiptError(code, message, statusCode, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  err.details = details;
  return err;
}

/**
 * Deterministic JSON serialization with recursively sorted object keys.
 */
export function canonicalizeReceiptPayload(value) {
  if (value === null || value === undefined) {
    return "null";
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeReceiptPayload(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    const pairs = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalizeReceiptPayload(value[key])}`
    );
    return `{${pairs.join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function normalizeAddress(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function normalizeId(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function signCanonicalBody(body, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(canonicalizeReceiptPayload(body))
    .digest("base64url");
}

/**
 * Parse the download receipt keyring from environment variables or a plain object.
 * Fails fast on malformed key IDs or secrets shorter than MIN_RECEIPT_KEY_BYTES.
 */
export function loadDownloadReceiptKeyring(env = process.env) {
  const keys = new Map();
  const rawKeys = String(env?.DOWNLOAD_RECEIPT_KEYS || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const entry of rawKeys) {
    const sep = entry.indexOf(":");
    const kid = sep > 0 ? entry.slice(0, sep).trim() : "";
    const secretB64 = sep > 0 ? entry.slice(sep + 1).trim() : "";
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(kid)) {
      throw createReceiptError(
        "VALIDATION_FAILED",
        "DOWNLOAD_RECEIPT_KEYS contains an entry with an invalid key id.",
        400,
        { reason: "invalid_key_id" }
      );
    }
    const secret = Buffer.from(secretB64, "base64");
    if (secret.length < MIN_RECEIPT_KEY_BYTES) {
      throw createReceiptError(
        "VALIDATION_FAILED",
        `Download receipt key "${kid}" must decode to at least ${MIN_RECEIPT_KEY_BYTES} bytes.`,
        400,
        { reason: "weak_key", keyId: kid }
      );
    }
    keys.set(kid, secret);
  }

  const revoked = new Set(
    String(env?.DOWNLOAD_RECEIPT_REVOKED_KEY_IDS || "")
      .split(",")
      .map((kid) => kid.trim())
      .filter(Boolean)
  );
  const activeKeyId =
    String(env?.DOWNLOAD_RECEIPT_ACTIVE_KEY_ID || "").trim() || null;

  return { activeKeyId, keys, revoked };
}

/**
 * Validate and sanitize a download event before signing.
 * Explicitly excludes raw credentials (capability tokens, signed URLs, secrets).
 */
export function normalizeDownloadAuditEvent(downloadEvent) {
  if (!downloadEvent || typeof downloadEvent !== "object") {
    throw createReceiptError(
      "VALIDATION_FAILED",
      "A download event object is required to issue an audit receipt.",
      400,
      { reason: "invalid_event" }
    );
  }

  const downloadId = normalizeId(
    downloadEvent.downloadId ?? downloadEvent.capabilityId
  );
  const courseId = normalizeId(
    downloadEvent.courseId ?? downloadEvent.materialId
  );
  const buyerAddress = normalizeAddress(downloadEvent.buyerAddress);
  const outcome = normalizeId(downloadEvent.outcome) || "granted";

  if (!downloadId) {
    throw createReceiptError(
      "VALIDATION_FAILED",
      "downloadId (or capabilityId) is required.",
      400,
      { field: "downloadId" }
    );
  }
  if (!courseId) {
    throw createReceiptError(
      "VALIDATION_FAILED",
      "courseId (or materialId) is required.",
      400,
      { field: "courseId" }
    );
  }
  if (!buyerAddress) {
    throw createReceiptError(
      "VALIDATION_FAILED",
      "buyerAddress is required.",
      400,
      { field: "buyerAddress" }
    );
  }
  if (!ALLOWED_DOWNLOAD_OUTCOMES.includes(outcome)) {
    throw createReceiptError(
      "VALIDATION_FAILED",
      `Unsupported download outcome "${outcome}".`,
      400,
      { field: "outcome", allowed: ALLOWED_DOWNLOAD_OUTCOMES }
    );
  }

  const bytesServed =
    downloadEvent.bytesServed === undefined || downloadEvent.bytesServed === null
      ? null
      : Number(downloadEvent.bytesServed);
  if (
    bytesServed !== null &&
    (!Number.isSafeInteger(bytesServed) || bytesServed < 0)
  ) {
    throw createReceiptError(
      "VALIDATION_FAILED",
      "bytesServed must be a non-negative safe integer when provided.",
      400,
      { field: "bytesServed" }
    );
  }

  const byteRangeStart =
    downloadEvent.byteRangeStart === undefined ||
    downloadEvent.byteRangeStart === null
      ? null
      : Number(downloadEvent.byteRangeStart);
  const byteRangeEnd =
    downloadEvent.byteRangeEnd === undefined ||
    downloadEvent.byteRangeEnd === null
      ? null
      : Number(downloadEvent.byteRangeEnd);

  if (
    byteRangeStart !== null &&
    (!Number.isSafeInteger(byteRangeStart) || byteRangeStart < 0)
  ) {
    throw createReceiptError(
      "VALIDATION_FAILED",
      "byteRangeStart must be a non-negative safe integer.",
      400,
      { field: "byteRangeStart" }
    );
  }
  if (
    byteRangeEnd !== null &&
    (!Number.isSafeInteger(byteRangeEnd) ||
      byteRangeEnd < (byteRangeStart ?? 0))
  ) {
    throw createReceiptError(
      "VALIDATION_FAILED",
      "byteRangeEnd must be >= byteRangeStart.",
      400,
      { field: "byteRangeEnd" }
    );
  }

  return {
    downloadId,
    courseId,
    buyerAddress,
    buyerHash: sha256Hex(buyerAddress),
    creatorAddress: normalizeAddress(downloadEvent.creatorAddress),
    entitlementId: normalizeId(downloadEvent.entitlementId),
    capabilityId: normalizeId(downloadEvent.capabilityId),
    outcome,
    decisionSource: normalizeId(downloadEvent.decisionSource),
    denialReason: outcome === "denied" ? normalizeId(downloadEvent.denialReason) : null,
    contentHash: normalizeId(downloadEvent.contentHash),
    bytesServed,
    byteRangeStart,
    byteRangeEnd,
  };
}

/**
 * Enforce authorization for issuing, reading, or reissuing a course-download
 * audit receipt.
 */
export function assertDownloadReceiptAccess({
  subject,
  requester,
  mode = "read",
}) {
  if (!requester || typeof requester !== "object") {
    throw createReceiptError(
      "AUTH_UNAUTHENTICATED",
      "Authentication is required to access download audit receipts.",
      401,
      { mode }
    );
  }

  const role = normalizeId(requester.role)?.toLowerCase() || "";
  const permissions = Array.isArray(requester.permissions)
    ? requester.permissions
    : [];

  if (
    PRIVILEGED_ROLES.has(role) ||
    permissions.includes("*") ||
    permissions.includes("downloads:audit")
  ) {
    return { authorized: true, via: "privileged" };
  }

  if (mode === "reissue") {
    throw createReceiptError(
      "AUTH_FORBIDDEN",
      "Only admins, auditors, or system operators may revoke and reissue download receipts.",
      403,
      { mode }
    );
  }

  const requesterAddress = normalizeAddress(
    requester.walletAddress ?? requester.address
  );
  const requesterHash = requesterAddress ? sha256Hex(requesterAddress) : null;
  const subjectBuyerHash =
    subject?.buyerHash ||
    (subject?.buyerAddress ? sha256Hex(normalizeAddress(subject.buyerAddress)) : null);
  const subjectCreatorHash =
    subject?.creatorHash ||
    (subject?.creatorAddress
      ? sha256Hex(normalizeAddress(subject.creatorAddress))
      : null);

  if (requesterHash && subjectBuyerHash && requesterHash === subjectBuyerHash) {
    return { authorized: true, via: "buyer" };
  }

  if (
    requesterHash &&
    subjectCreatorHash &&
    requesterHash === subjectCreatorHash
  ) {
    return { authorized: true, via: "creator" };
  }

  throw createReceiptError(
    "AUTH_FORBIDDEN",
    "Requester is not authorized for this download audit receipt.",
    403,
    { mode }
  );
}

/**
 * Issue a signed course-download audit receipt for a single download event.
 */
export function issueDownloadAuditReceipt({
  downloadEvent,
  requester,
  keyring = loadDownloadReceiptKeyring(),
  now = new Date(),
  supersedesReceiptId = null,
}) {
  const normalized = normalizeDownloadAuditEvent(downloadEvent);
  assertDownloadReceiptAccess({
    subject: normalized,
    requester,
    mode: supersedesReceiptId ? "reissue" : "issue",
  });

  const keyId = keyring?.activeKeyId || null;
  const secret = keyId ? keyring?.keys?.get(keyId) : null;
  if (!keyId || !secret || keyring?.revoked?.has(keyId)) {
    throw createReceiptError(
      "SERVICE_UNAVAILABLE",
      "Download audit receipt signing key is unavailable or revoked.",
      503,
      { reason: "signing_key_unavailable", keyId }
    );
  }

  const issuedAt = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(issuedAt.getTime())) {
    throw createReceiptError(
      "VALIDATION_FAILED",
      "Invalid issuance timestamp.",
      400,
      { field: "now" }
    );
  }

  const receiptSeed = supersedesReceiptId
    ? `${normalized.downloadId}:${normalized.courseId}:${normalized.outcome}:${supersedesReceiptId}`
    : `${normalized.downloadId}:${normalized.courseId}:${normalized.outcome}`;

  const body = {
    version: DOWNLOAD_AUDIT_RECEIPT_VERSION,
    algorithm: DOWNLOAD_AUDIT_RECEIPT_ALGORITHM,
    keyId,
    receiptId: sha256Hex(receiptSeed).slice(0, 32),
    downloadId: normalized.downloadId,
    courseId: normalized.courseId,
    buyerHash: normalized.buyerHash,
    creatorHash: normalized.creatorAddress
      ? sha256Hex(normalized.creatorAddress)
      : null,
    entitlementId: normalized.entitlementId,
    capabilityId: normalized.capabilityId,
    outcome: normalized.outcome,
    decisionSource: normalized.decisionSource,
    denialReason: normalized.denialReason,
    contentHash: normalized.contentHash,
    bytesServed: normalized.bytesServed,
    byteRangeStart: normalized.byteRangeStart,
    byteRangeEnd: normalized.byteRangeEnd,
    supersedesReceiptId: normalizeId(supersedesReceiptId),
    issuedAt: issuedAt.toISOString(),
  };

  return {
    ...body,
    signature: signCanonicalBody(body, secret),
  };
}

/**
 * Verify a signed course-download audit receipt.
 * Never throws on malformed input; always returns `{ valid, reason }`.
 */
export function verifyDownloadAuditReceipt(
  receipt,
  { keyring = loadDownloadReceiptKeyring(), expectedEvent = null } = {}
) {
  const fail = (reason) => ({ valid: false, reason });

  if (!receipt || typeof receipt !== "object") return fail("malformed");
  if (receipt.version !== DOWNLOAD_AUDIT_RECEIPT_VERSION) {
    return fail("unsupported_version");
  }
  if (receipt.algorithm !== DOWNLOAD_AUDIT_RECEIPT_ALGORITHM) {
    return fail("unsupported_algorithm");
  }
  if (typeof receipt.signature !== "string" || !receipt.signature) {
    return fail("malformed");
  }
  if (typeof receipt.keyId !== "string" || !receipt.keyId) {
    return fail("malformed");
  }
  if (keyring?.revoked?.has(receipt.keyId)) {
    return fail("key_revoked");
  }

  const secret = keyring?.keys?.get(receipt.keyId);
  if (!secret) {
    return fail("unknown_key");
  }

  if (receipt.status === "superseded") {
    return fail("receipt_superseded");
  }

  const body = { ...receipt };
  delete body.signature;
  delete body.status;
  delete body.supersededBy;
  delete body.revocationReason;
  delete body.revokedAt;

  const expectedSig = Buffer.from(signCanonicalBody(body, secret));
  const givenSig = Buffer.from(receipt.signature);
  if (
    expectedSig.length !== givenSig.length ||
    !crypto.timingSafeEqual(expectedSig, givenSig)
  ) {
    return fail("bad_signature");
  }

  if (expectedEvent) {
    const expectedDownloadId = normalizeId(
      expectedEvent.downloadId ?? expectedEvent.capabilityId
    );
    const expectedCourseId = normalizeId(
      expectedEvent.courseId ?? expectedEvent.materialId
    );
    const expectedBuyerHash = expectedEvent.buyerHash
      ? String(expectedEvent.buyerHash)
      : expectedEvent.buyerAddress
        ? sha256Hex(normalizeAddress(expectedEvent.buyerAddress))
        : null;

    if (expectedDownloadId && receipt.downloadId !== expectedDownloadId) {
      return fail("event_mismatch");
    }
    if (expectedCourseId && receipt.courseId !== expectedCourseId) {
      return fail("event_mismatch");
    }
    if (expectedBuyerHash && receipt.buyerHash !== expectedBuyerHash) {
      return fail("event_mismatch");
    }
    if (expectedEvent.outcome && receipt.outcome !== expectedEvent.outcome) {
      return fail("event_mismatch");
    }
    if (
      expectedEvent.contentHash &&
      receipt.contentHash !== normalizeId(expectedEvent.contentHash)
    ) {
      return fail("event_mismatch");
    }
  }

  return { valid: true, reason: null };
}

/**
 * Create an idempotent, retry-capable store for signed course-download audit
 * receipts. Accepts an optional persistence adapter `{ findByDownloadId, save }`
 * so callers can back it with MongoDB or run fully in memory.
 */
export function createDownloadAuditReceiptStore({
  keyring,
  adapter = null,
  maxRetries = 3,
} = {}) {
  const memoryByDownloadId = new Map();
  const memoryHistory = [];

  const persistence = adapter || {
    async findByDownloadId(downloadId) {
      return memoryByDownloadId.get(downloadId) || null;
    },
    async save(receipt) {
      memoryByDownloadId.set(receipt.downloadId, receipt);
      memoryHistory.push(receipt);
      return receipt;
    },
  };

  async function withTransientRetry(fn, limit) {
    let attempt = 0;
    let lastError;
    while (attempt < limit) {
      attempt += 1;
      try {
        const value = await fn(attempt);
        return { value, attempts: attempt };
      } catch (err) {
        lastError = err;
        const retryable = Boolean(err?.retryable);
        if (!retryable || attempt >= limit) {
          throw err;
        }
      }
    }
    throw lastError;
  }

  return {
    async issueOrGet({
      downloadEvent,
      requester,
      now = new Date(),
      retries = maxRetries,
    }) {
      const normalized = normalizeDownloadAuditEvent(downloadEvent);
      assertDownloadReceiptAccess({
        subject: normalized,
        requester,
        mode: "issue",
      });

      const existing = await persistence.findByDownloadId(normalized.downloadId);
      if (existing) {
        if (
          existing.courseId !== normalized.courseId ||
          existing.buyerHash !== normalized.buyerHash ||
          existing.outcome !== normalized.outcome
        ) {
          throw createReceiptError(
            "CONFLICT_STATE",
            "A receipt with this downloadId already exists for different download metadata.",
            409,
            { downloadId: normalized.downloadId }
          );
        }
        return {
          receipt: existing,
          created: false,
          idempotentReplay: true,
          attempts: 1,
        };
      }

      const receipt = issueDownloadAuditReceipt({
        downloadEvent: normalized,
        requester,
        keyring,
        now,
      });

      const { attempts } = await withTransientRetry(
        () => persistence.save(receipt),
        Math.max(1, retries)
      );

      return {
        receipt,
        created: true,
        idempotentReplay: false,
        attempts,
      };
    },

    async getReceipt({ downloadId, requester }) {
      const id = normalizeId(downloadId);
      if (!id) {
        throw createReceiptError(
          "VALIDATION_FAILED",
          "downloadId is required.",
          400,
          { field: "downloadId" }
        );
      }
      const existing = await persistence.findByDownloadId(id);
      if (!existing) {
        throw createReceiptError(
          "NOT_FOUND",
          "No download audit receipt exists for this downloadId.",
          404,
          { downloadId: id }
        );
      }
      assertDownloadReceiptAccess({
        subject: existing,
        requester,
        mode: "read",
      });
      return existing;
    },

    async revokeAndReissue({
      downloadId,
      requester,
      nextKeyring,
      reason = "key_rotation",
      now = new Date(),
      retries = maxRetries,
    }) {
      const existing = await persistence.findByDownloadId(normalizeId(downloadId));
      if (!existing) {
        throw createReceiptError(
          "NOT_FOUND",
          "Cannot reissue: no existing download audit receipt found.",
          404,
          { downloadId }
        );
      }

      assertDownloadReceiptAccess({
        subject: existing,
        requester,
        mode: "reissue",
      });

      const activeKeyring = nextKeyring || keyring;
      const keyId = activeKeyring?.activeKeyId || null;
      const secret = keyId ? activeKeyring?.keys?.get(keyId) : null;
      if (!keyId || !secret || activeKeyring?.revoked?.has(keyId)) {
        throw createReceiptError(
          "SERVICE_UNAVAILABLE",
          "Replacement signing key is unavailable or revoked.",
          503,
          { reason: "signing_key_unavailable", keyId }
        );
      }

      const issuedAt = now instanceof Date ? now : new Date(now);
      const replacementBody = {
        version: DOWNLOAD_AUDIT_RECEIPT_VERSION,
        algorithm: DOWNLOAD_AUDIT_RECEIPT_ALGORITHM,
        keyId,
        receiptId: sha256Hex(
          `${existing.downloadId}:${existing.courseId}:${existing.outcome}:${existing.receiptId}`
        ).slice(0, 32),
        downloadId: existing.downloadId,
        courseId: existing.courseId,
        buyerHash: existing.buyerHash,
        creatorHash: existing.creatorHash ?? null,
        entitlementId: existing.entitlementId ?? null,
        capabilityId: existing.capabilityId ?? null,
        outcome: existing.outcome,
        decisionSource: existing.decisionSource ?? null,
        denialReason: existing.denialReason ?? null,
        contentHash: existing.contentHash ?? null,
        bytesServed: existing.bytesServed ?? null,
        byteRangeStart: existing.byteRangeStart ?? null,
        byteRangeEnd: existing.byteRangeEnd ?? null,
        supersedesReceiptId: existing.receiptId,
        issuedAt: issuedAt.toISOString(),
      };

      const replacement = {
        ...replacementBody,
        signature: signCanonicalBody(replacementBody, secret),
      };

      const supersededRecord = {
        ...existing,
        status: "superseded",
        supersededBy: replacement.receiptId,
        revocationReason: reason,
        revokedAt: issuedAt.toISOString(),
      };

      const { attempts } = await withTransientRetry(async () => {
        await persistence.save(replacement);
        return replacement;
      }, Math.max(1, retries));

      return {
        receipt: replacement,
        superseded: supersededRecord,
        attempts,
      };
    },

    getHistory() {
      return [...memoryHistory];
    },
  };
}
