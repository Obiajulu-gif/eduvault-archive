import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildImportProvenance } from "./provenance.js";
import {
  PROVENANCE_ATTESTATION_VERSION,
  loadProvenanceKeyring,
  signImportProvenance,
  verifyAndAcceptImportBatch,
  verifyImportProvenance,
} from "./signedProvenance.js";

const SECRET_V1 = crypto.randomBytes(32).toString("base64");
const SECRET_V2 = crypto.randomBytes(32).toString("base64");

function makeKeyring(overrides = {}) {
  return loadProvenanceKeyring({
    PROVENANCE_SIGNING_KEYS: `prov-v1:${SECRET_V1},prov-v2:${SECRET_V2}`,
    PROVENANCE_ACTIVE_KEY_ID: "prov-v1",
    PROVENANCE_REVOKED_KEY_IDS: "",
    ...overrides,
  });
}

function sampleImport(index = 1) {
  const payload = {
    externalId: `sis-${1000 + index}`,
    title: `Linear Algebra Module ${index}`,
    storageKey: `ipfs://bafy-module-${index}`,
    price: 15,
  };
  const provenance = buildImportProvenance({
    importBatchId: "batch-2026-12-19",
    format: "csv",
    sourceName: "catalog.csv",
    recordIndex: index,
    externalId: payload.externalId,
    actorAddress: "GIMPORTER123",
    actorUserId: "importer-1",
    now: new Date("2026-12-19T09:00:00.000Z"),
  });
  return { payload, provenance };
}

describe("signed provenance checks for imported data (#1277)", () => {
  it("signs and verifies imported provenance and payload integrity", () => {
    const keyring = makeKeyring();
    const { payload, provenance } = sampleImport(1);
    const now = new Date("2026-12-19T09:00:00.000Z");

    const signed = signImportProvenance({
      provenance,
      payload,
      actor: { id: "importer-1", role: "importer" },
      keyring,
      now,
      nonce: "nonce-1",
    });

    expect(signed.attestation.version).toBe(PROVENANCE_ATTESTATION_VERSION);
    expect(signed.origin.importBatchId).toBe("batch-2026-12-19");

    const result = verifyImportProvenance({
      provenance: signed,
      payload,
      keyring,
      now,
    });
    expect(result).toEqual({ valid: true, status: "verified", reason: null });
  });

  it("enforces authorization for signing and batch ingestion", async () => {
    const keyring = makeKeyring();
    const { payload, provenance } = sampleImport(1);

    expect(() =>
      signImportProvenance({
        provenance,
        payload,
        actor: null,
        keyring,
      })
    ).toThrow(/Authentication is required/);

    expect(() =>
      signImportProvenance({
        provenance,
        payload,
        actor: { id: "student-1", role: "learner" },
        keyring,
      })
    ).toThrow(/not authorized/);

    await expect(
      verifyAndAcceptImportBatch({
        records: [],
        actor: { id: "auditor-1", role: "auditor" },
        keyring,
        persistRecord: async () => {},
      })
    ).rejects.toThrow(/not authorized/);
  });

  it("rejects payload tampering, origin tampering, revoked keys, clock skew, and replays", () => {
    const keyring = makeKeyring();
    const { payload, provenance } = sampleImport(2);
    const now = new Date("2026-12-19T09:00:00.000Z");

    const signed = signImportProvenance({
      provenance,
      payload,
      actor: { id: "admin-1", role: "admin" },
      keyring,
      now,
      nonce: "unique-nonce-2",
    });

    expect(
      verifyImportProvenance({
        provenance: signed,
        payload: { ...payload, price: 0 },
        keyring,
        now,
      })
    ).toEqual({ valid: false, status: "rejected", reason: "payload_tampered" });

    expect(
      verifyImportProvenance({
        provenance: {
          ...signed,
          origin: { ...signed.origin, name: "forged.csv" },
        },
        payload,
        keyring,
        now,
      })
    ).toEqual({ valid: false, status: "rejected", reason: "origin_tampered" });

    expect(
      verifyImportProvenance({
        provenance: {
          ...signed,
          attestation: { ...signed.attestation, signature: "tampered-sig" },
        },
        payload,
        keyring,
        now,
      })
    ).toEqual({ valid: false, status: "rejected", reason: "bad_signature" });

    const revokedKeyring = makeKeyring({
      PROVENANCE_REVOKED_KEY_IDS: "prov-v1",
    });
    expect(
      verifyImportProvenance({
        provenance: signed,
        payload,
        keyring: revokedKeyring,
        now,
      }).reason
    ).toBe("key_revoked");

    expect(
      verifyImportProvenance({
        provenance: signed,
        payload,
        keyring,
        now: new Date("2026-12-19T08:00:00.000Z"),
        maxClockSkewMs: 60_000,
      }).reason
    ).toBe("future_timestamp");

    const seenNonces = new Set();
    expect(
      verifyImportProvenance({
        provenance: signed,
        payload,
        keyring,
        now,
        seenNonces,
      }).valid
    ).toBe(true);
    expect(
      verifyImportProvenance({
        provenance: signed,
        payload,
        keyring,
        now,
        seenNonces,
      }).reason
    ).toBe("replay_detected");
  });

  it("supports legacy unsigned compatibility mode while failing closed by default", () => {
    const keyring = makeKeyring();
    const { payload, provenance } = sampleImport(3);

    expect(
      verifyImportProvenance({ provenance, payload, keyring })
    ).toEqual({
      valid: false,
      status: "rejected",
      reason: "missing_attestation",
    });

    expect(
      verifyImportProvenance({
        provenance,
        payload,
        keyring,
        allowLegacyUnsigned: true,
      })
    ).toEqual({
      valid: true,
      status: "legacy_unsigned",
      reason: "unsigned_legacy_record",
    });
  });

  it("quarantines invalid records, retries transient write errors, and rolls back on atomic failure", async () => {
    const keyring = makeKeyring();
    const now = new Date("2026-12-19T09:00:00.000Z");
    const actor = { id: "importer-1", role: "importer" };

    const rec1 = sampleImport(1);
    const rec2 = sampleImport(2);
    const rec3 = sampleImport(3);

    const signed1 = {
      payload: rec1.payload,
      provenance: signImportProvenance({
        ...rec1,
        actor,
        keyring,
        now,
        nonce: "n1",
      }),
    };
    const tampered2 = {
      payload: { ...rec2.payload, title: "Tampered Title" },
      provenance: signImportProvenance({
        ...rec2,
        actor,
        keyring,
        now,
        nonce: "n2",
      }),
    };
    const signed3 = {
      payload: rec3.payload,
      provenance: signImportProvenance({
        ...rec3,
        actor,
        keyring,
        now,
        nonce: "n3",
      }),
    };

    let rec1Attempts = 0;
    const stored = [];
    const summary = await verifyAndAcceptImportBatch({
      records: [signed1, tampered2, signed3],
      actor,
      keyring,
      now,
      maxRetries: 3,
      persistRecord: async (entry) => {
        if (entry.payload.externalId === "sis-1001" && rec1Attempts === 0) {
          rec1Attempts += 1;
          const err = new Error("transient mongo write error");
          err.retryable = true;
          throw err;
        }
        stored.push(entry.payload.externalId);
        return entry.payload.externalId;
      },
    });

    expect(stored).toEqual(["sis-1001", "sis-1003"]);
    expect(summary.accepted).toHaveLength(2);
    expect(summary.rejected).toEqual([
      { index: 1, reason: "payload_tampered", details: null },
    ]);
    expect(summary.retried).toEqual([{ index: 0, attempts: 2 }]);
    expect(summary.rolledBack).toBe(false);

    // Atomic batch rollback when a later write fails permanently.
    const rolledBackIds = [];
    const atomicSummary = await verifyAndAcceptImportBatch({
      records: [signed1, signed3],
      actor,
      keyring,
      now,
      atomic: true,
      maxRetries: 2,
      persistRecord: async (entry) => {
        if (entry.payload.externalId === "sis-1003") {
          throw new Error("permanent storage failure");
        }
        return entry.payload.externalId;
      },
      rollbackRecord: async (item) => {
        rolledBackIds.push(item.persisted);
      },
    });

    expect(atomicSummary.rolledBack).toBe(true);
    expect(atomicSummary.accepted).toEqual([]);
    expect(rolledBackIds).toEqual(["sis-1001"]);
    expect(atomicSummary.rollbackFailures).toEqual([]);
  });
});
