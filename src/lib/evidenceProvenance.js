import { createHash, timingSafeEqual } from "node:crypto";

const AUTHORIZED_IMPORTERS = new Set(["admin", "archivist", "auditor"]);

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

export function computeEvidenceDigest(payload) {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export function createEvidenceProvenance(payload, { importerRole, sourceUri } = {}) {
  if (!AUTHORIZED_IMPORTERS.has(importerRole)) {
    throw new Error("Unauthorized: insufficient permissions to import evidence");
  }
  if (!sourceUri) {
    throw new Error("Invalid provenance metadata: sourceUri is required");
  }
  return {
    algorithm: "sha256",
    digest: computeEvidenceDigest(payload),
    sourceUri,
    importerRole,
  };
}

export function verifyEvidenceProvenance(payload, expectedDigest) {
  if (typeof expectedDigest !== "string" || expectedDigest.length !== 64) {
    return false;
  }
  const actual = Buffer.from(computeEvidenceDigest(payload), "hex");
  const expected = Buffer.from(expectedDigest, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
