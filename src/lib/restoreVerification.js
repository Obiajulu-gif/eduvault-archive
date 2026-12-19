import { createHash } from "node:crypto";

const AUTHORIZED_ROLES = new Set(["admin", "archivist"]);

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function digest(payload) {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/**
 * Deterministically verifies that a restored record matches its archived snapshot.
 */
export function verifyArchivedRestore(archivedRecord, restoredRecord, { actorRole } = {}) {
  if (!AUTHORIZED_ROLES.has(actorRole)) {
    throw new Error("Unauthorized: insufficient permissions to verify restore");
  }
  if (!archivedRecord?.recordId || !restoredRecord?.recordId) {
    return { verified: false, recordId: null, reason: "missing_record_id" };
  }
  if (archivedRecord.recordId !== restoredRecord.recordId) {
    return {
      verified: false,
      recordId: archivedRecord.recordId,
      reason: "record_id_mismatch",
    };
  }

  const expectedDigest = digest(archivedRecord.payload ?? {});
  const actualDigest = digest(restoredRecord.payload ?? {});

  if (expectedDigest !== actualDigest) {
    return {
      verified: false,
      recordId: archivedRecord.recordId,
      reason: "payload_digest_mismatch",
    };
  }

  return {
    verified: true,
    recordId: archivedRecord.recordId,
    digest: actualDigest,
  };
}
