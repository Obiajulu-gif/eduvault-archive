/**
 * Signed provenance checks for imported catalog data (#1277).
 *
 * Extends `src/lib/backend/provenance.js` (#888) with cryptographic HMAC-SHA256
 * attestations binding both the immutable `provenance.origin` metadata and a
 * canonical SHA-256 digest of the imported record payload.
 *
 * Existing provenance documents remain backward-compatible: the attestation is
 * attached as an optional `provenance.attestation` sub-document, and callers
 * migrating older records can opt into `allowLegacyUnsigned: true` during
 * rollout while enforcing strict verification for all new imports.
 */

import crypto from "node:crypto";
import { PROVENANCE_KINDS } from "./provenance.js";

export const PROVENANCE_ATTESTATION_VERSION = "provenance-attestation.v1";
export const PROVENANCE_SIGNATURE_ALGORITHM = "HMAC-SHA256";
export const MIN_PROVENANCE_KEY_BYTES = 32;
export const DEFAULT_MAX_CLOCK_SKEW_MS = 300_000;

const SIGN_ROLES = new Set(["admin", "importer", "curator", "system"]);
const VERIFY_ROLES = new Set([
  "admin",
  "auditor",
  "importer",
  "curator",
  "maintainer",
  "system",
]);
const ROLLBACK_ROLES = new Set(["admin", "maintainer", "system"]);

function createProvenanceError(code, message, statusCode, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  err.details = details;
  return err;
}

/**
 * Deterministic canonical JSON serialization with sorted keys.
 */
export function canonicalizeValue(value) {
  if (value === null || value === undefined) {
    return "null";
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    const entries = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalizeValue(value[key])}`
    );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function hmacSign(body, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(canonicalizeValue(body))
    .digest("base64url");
}

/**
 * Parse provenance signing keys from environment variables or a plain object.
 */
export function loadProvenanceKeyring(env = process.env) {
  const keys = new Map();
  const entries = String(env?.PROVENANCE_SIGNING_KEYS || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const entry of entries) {
    const sep = entry.indexOf(":");
    const kid = sep > 0 ? entry.slice(0, sep).trim() : "";
    const secretB64 = sep > 0 ? entry.slice(sep + 1).trim() : "";
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(kid)) {
      throw createProvenanceError(
        "VALIDATION_FAILED",
        "PROVENANCE_SIGNING_KEYS contains an invalid key id.",
        400,
        { reason: "invalid_key_id" }
      );
    }
    const secret = Buffer.from(secretB64, "base64");
    if (secret.length < MIN_PROVENANCE_KEY_BYTES) {
      throw createProvenanceError(
        "VALIDATION_FAILED",
        `Provenance signing key "${kid}" must decode to at least ${MIN_PROVENANCE_KEY_BYTES} bytes.`,
        400,
        { reason: "weak_key", keyId: kid }
      );
    }
    keys.set(kid, secret);
  }

  const revoked = new Set(
    String(env?.PROVENANCE_REVOKED_KEY_IDS || "")
      .split(",")
      .map((kid) => kid.trim())
      .filter(Boolean)
  );
  const activeKeyId =
    String(env?.PROVENANCE_ACTIVE_KEY_ID || "").trim() || null;

  return { activeKeyId, keys, revoked };
}

/**
 * Enforce role/permission authorization for signing, verifying, or rolling back
 * imported provenance batches.
 */
export function assertProvenanceAuthorization({ actor, action = "verify" }) {
  if (!actor || typeof actor !== "object") {
    throw createProvenanceError(
      "AUTH_UNAUTHENTICATED",
      "Authentication is required for provenance operations.",
      401,
      { action }
    );
  }

  const role = String(actor.role || "").trim().toLowerCase();
  const permissions = Array.isArray(actor.permissions) ? actor.permissions : [];

  if (permissions.includes("*")) {
    return true;
  }

  if (action === "sign" || action === "import") {
    if (
      SIGN_ROLES.has(role) ||
      permissions.includes("imports:write") ||
      permissions.includes("catalog:manage")
    ) {
      return true;
    }
  } else if (action === "rollback") {
    if (ROLLBACK_ROLES.has(role) || permissions.includes("catalog:manage")) {
      return true;
    }
  } else if (action === "verify") {
    if (
      VERIFY_ROLES.has(role) ||
      permissions.includes("imports:read") ||
      permissions.includes("imports:write")
    ) {
      return true;
    }
  }

  throw createProvenanceError(
    "AUTH_FORBIDDEN",
    `Actor is not authorized to perform provenance "${action}" action.`,
    403,
    { action, role: role || null }
  );
}

/**
 * Compute a stable SHA-256 digest over the imported payload, excluding runtime
 * persistence fields (`_id`, `provenance`, `attestation`).
 */
export function computeImportPayloadDigest(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw createProvenanceError(
      "VALIDATION_FAILED",
      "Imported record payload must be a non-null object.",
      400,
      { reason: "invalid_payload" }
    );
  }

  const normalized = { ...payload };
  delete normalized._id;
  delete normalized.provenance;
  delete normalized.attestation;
  return sha256Hex(canonicalizeValue(normalized));
}

function computeOriginDigest(provenance) {
  return sha256Hex(
    canonicalizeValue({
      schemaVersion: provenance.schemaVersion ?? 1,
      kind: provenance.kind ?? null,
      origin: provenance.origin ?? null,
      transform: provenance.transform ?? null,
    })
  );
}

/**
 * Sign an import provenance object and bind it to the imported record payload.
 * Returns a new provenance object containing `attestation` without mutating the
 * input object.
 */
export function signImportProvenance({
  provenance,
  payload,
  actor,
  keyring = loadProvenanceKeyring(),
  now = new Date(),
  nonce = null,
}) {
  assertProvenanceAuthorization({ actor, action: "sign" });

  if (
    !provenance ||
    typeof provenance !== "object" ||
    provenance.kind !== PROVENANCE_KINDS.IMPORT ||
    !provenance.origin?.importBatchId
  ) {
    throw createProvenanceError(
      "VALIDATION_FAILED",
      "Signed provenance requires an import provenance object with origin.importBatchId.",
      400,
      { reason: "invalid_import_provenance" }
    );
  }

  const keyId = keyring?.activeKeyId || null;
  const secret = keyId ? keyring?.keys?.get(keyId) : null;
  if (!keyId || !secret || keyring?.revoked?.has(keyId)) {
    throw createProvenanceError(
      "SERVICE_UNAVAILABLE",
      "Provenance signing key is unavailable or revoked.",
      503,
      { reason: "signing_key_unavailable", keyId }
    );
  }

  const signedDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(signedDate.getTime())) {
    throw createProvenanceError(
      "VALIDATION_FAILED",
      "Invalid signing timestamp.",
      400,
      { field: "now" }
    );
  }

  const attestationBody = {
    version: PROVENANCE_ATTESTATION_VERSION,
    algorithm: PROVENANCE_SIGNATURE_ALGORITHM,
    keyId,
    importBatchId: String(provenance.origin.importBatchId),
    originDigest: computeOriginDigest(provenance),
    payloadDigest: computeImportPayloadDigest(payload),
    nonce: nonce ? String(nonce) : crypto.randomBytes(16).toString("hex"),
    signedAt: signedDate.toISOString(),
    signer: {
      id: actor.id ? String(actor.id) : null,
      role: actor.role ? String(actor.role) : null,
    },
  };

  return {
    ...provenance,
    attestation: {
      ...attestationBody,
      signature: hmacSign(attestationBody, secret),
    },
  };
}

/**
 * Verify a signed import provenance object against the imported payload and
 * keyring. Pure and non-throwing for invalid data.
 */
export function verifyImportProvenance({
  provenance,
  payload,
  keyring = loadProvenanceKeyring(),
  now = new Date(),
  maxClockSkewMs = DEFAULT_MAX_CLOCK_SKEW_MS,
  allowLegacyUnsigned = false,
  seenNonces = null,
}) {
  const reject = (reason, details = null) => ({
    valid: false,
    status: "rejected",
    reason,
    ...(details ? { details } : {}),
  });

  if (!provenance || typeof provenance !== "object") {
    return reject("missing_provenance");
  }
  if (provenance.kind !== PROVENANCE_KINDS.IMPORT) {
    return reject("unsupported_kind");
  }

  const attestation = provenance.attestation;
  if (!attestation) {
    if (allowLegacyUnsigned) {
      return {
        valid: true,
        status: "legacy_unsigned",
        reason: "unsigned_legacy_record",
      };
    }
    return reject("missing_attestation");
  }

  if (typeof attestation !== "object") {
    return reject("malformed_attestation");
  }
  if (attestation.version !== PROVENANCE_ATTESTATION_VERSION) {
    return reject("unsupported_version");
  }
  if (attestation.algorithm !== PROVENANCE_SIGNATURE_ALGORITHM) {
    return reject("unsupported_algorithm");
  }
  if (
    typeof attestation.keyId !== "string" ||
    !attestation.keyId ||
    typeof attestation.signature !== "string" ||
    !attestation.signature ||
    typeof attestation.nonce !== "string" ||
    !attestation.nonce
  ) {
    return reject("malformed_attestation");
  }

  if (keyring?.revoked?.has(attestation.keyId)) {
    return reject("key_revoked", { keyId: attestation.keyId });
  }
  const secret = keyring?.keys?.get(attestation.keyId);
  if (!secret) {
    return reject("unknown_key", { keyId: attestation.keyId });
  }

  const signedAtMs = Date.parse(attestation.signedAt);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (Number.isNaN(signedAtMs) || Number.isNaN(nowMs)) {
    return reject("invalid_timestamp");
  }
  if (signedAtMs > nowMs + maxClockSkewMs) {
    return reject("future_timestamp", {
      signedAt: attestation.signedAt,
      maxClockSkewMs,
    });
  }

  if (seenNonces instanceof Set && seenNonces.has(attestation.nonce)) {
    return reject("replay_detected", { nonce: attestation.nonce });
  }

  const expectedOriginDigest = computeOriginDigest(provenance);
  if (attestation.originDigest !== expectedOriginDigest) {
    return reject("origin_tampered");
  }

  let expectedPayloadDigest;
  try {
    expectedPayloadDigest = computeImportPayloadDigest(payload);
  } catch {
    return reject("invalid_payload");
  }
  if (attestation.payloadDigest !== expectedPayloadDigest) {
    return reject("payload_tampered");
  }

  const body = { ...attestation };
  delete body.signature;
  const expectedSig = Buffer.from(hmacSign(body, secret));
  const givenSig = Buffer.from(attestation.signature);
  if (
    expectedSig.length !== givenSig.length ||
    !crypto.timingSafeEqual(expectedSig, givenSig)
  ) {
    return reject("bad_signature");
  }

  if (seenNonces instanceof Set) {
    seenNonces.add(attestation.nonce);
  }

  return {
    valid: true,
    status: "verified",
    reason: null,
  };
}

/**
 * Verify and ingest a batch of imported records with signed provenance checks,
 * retry on transient persistence failures, quarantine of invalid records, and
 * optional atomic rollback when a write permanently fails.
 */
export async function verifyAndAcceptImportBatch({
  records = [],
  actor,
  keyring = loadProvenanceKeyring(),
  persistRecord,
  rollbackRecord = null,
  atomic = false,
  maxRetries = 3,
  allowLegacyUnsigned = false,
  now = new Date(),
  maxClockSkewMs = DEFAULT_MAX_CLOCK_SKEW_MS,
}) {
  assertProvenanceAuthorization({ actor, action: "import" });

  if (!Array.isArray(records)) {
    throw createProvenanceError(
      "VALIDATION_FAILED",
      "records must be an array.",
      400,
      { field: "records" }
    );
  }
  if (typeof persistRecord !== "function") {
    throw createProvenanceError(
      "VALIDATION_FAILED",
      "persistRecord callback is required.",
      400,
      { field: "persistRecord" }
    );
  }

  const seenNonces = new Set();
  const accepted = [];
  const rejected = [];
  const retried = [];
  let rolledBack = false;
  const rollbackFailures = [];

  async function persistWithRetry(entry, index) {
    let attempt = 0;
    const limit = Math.max(1, maxRetries);
    while (attempt < limit) {
      attempt += 1;
      try {
        const result = await persistRecord(entry, { index, attempt });
        if (attempt > 1) {
          retried.push({ index, attempts: attempt });
        }
        return result;
      } catch (err) {
        if (!err?.retryable || attempt >= limit) {
          throw err;
        }
      }
    }
    return null;
  }

  async function runRollback() {
    rolledBack = true;
    for (let i = accepted.length - 1; i >= 0; i -= 1) {
      const item = accepted[i];
      if (typeof rollbackRecord === "function") {
        try {
          await rollbackRecord(item);
        } catch (err) {
          rollbackFailures.push({
            index: item.index,
            error: err?.message || "rollback_failed",
          });
        }
      }
    }
  }

  for (let index = 0; index < records.length; index += 1) {
    const entry = records[index];
    const verification = verifyImportProvenance({
      provenance: entry?.provenance,
      payload: entry?.payload,
      keyring,
      now,
      maxClockSkewMs,
      allowLegacyUnsigned,
      seenNonces,
    });

    if (!verification.valid) {
      rejected.push({
        index,
        reason: verification.reason,
        details: verification.details || null,
      });
      continue;
    }

    try {
      const persisted = await persistWithRetry(entry, index);
      accepted.push({
        index,
        status: verification.status,
        persisted,
      });
    } catch (err) {
      rejected.push({
        index,
        reason: "persistence_failed",
        error: err?.message || "unknown_error",
      });
      if (atomic) {
        await runRollback();
        break;
      }
    }
  }

  return {
    accepted: rolledBack ? [] : accepted,
    rejected,
    retried,
    rolledBack,
    rollbackFailures,
  };
}
