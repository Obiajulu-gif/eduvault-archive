import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DIFF_CHANGE_TYPE,
  DIFF_IMPACT,
  getLearnerMaterialVersionDiff,
} from "../../src/lib/materials/learnerVersionDiff.js";

const noSleep = async () => {};

function createInMemoryCollection(initial = []) {
  const docs = initial.map((d) => structuredClone(d));
  return {
    async findOne(query = {}) {
      const found = docs.find((doc) =>
        Object.entries(query).every(([k, v]) => doc[k] === v)
      );
      return found ? structuredClone(found) : null;
    },
    find(query = {}) {
      const matched = docs.filter((doc) =>
        Object.entries(query).every(([k, v]) => doc[k] === v)
      );
      return {
        async toArray() {
          return matched.map((d) => structuredClone(d));
        },
        async *[Symbol.asyncIterator]() {
          for (const d of matched) yield structuredClone(d);
        },
      };
    },
  };
}

function createMockDb(seed = {}) {
  const map = new Map();
  for (const [name, rows] of Object.entries(seed)) {
    map.set(name, createInMemoryCollection(rows));
  }
  return {
    collection(name) {
      if (!map.has(name)) map.set(name, createInMemoryCollection());
      return map.get(name);
    },
  };
}

describe("deterministic material version diff for learner access (#1200)", () => {
  const baseMaterialV3 = {
    _id: "mat-100",
    materialId: "mat-100",
    userAddress: "gcreator_1",
    version: 3,
    title: "Soroban Smart Contracts — 2nd Edition",
    description: "Updated with Soroban SDK v22 examples.",
    price: 25,
    visibility: "public",
    usageRights: "commercial-allowed",
    tags: ["soroban", "stellar", "rust"],
    contentDigest: "sha256:v3digest",
    // Sensitive / internal fields that MUST NOT leak to learners
    storageKey: "private/bucket/v3.pdf",
    ipfsCid: "bafySecretCidV3",
    moderationNotes: "Internal reviewer note #42",
  };

  const historyV3 = [
    {
      materialId: "mat-100",
      version: 2,
      changeReason: "Fixed typos and updated license",
      updatedAt: "2026-10-05T10:00:00.000Z",
      changes: {
        title: { from: "Soroban Smart Contracts", to: "Soroban Smart Contracts — Revised" },
        usageRights: { from: "personal-only", to: "commercial-allowed" },
        storageKey: { from: "private/bucket/v1.pdf", to: "private/bucket/v2.pdf" },
        tags: { from: ["rust", "stellar"], to: ["stellar", "rust", "soroban"] },
      },
    },
    {
      materialId: "mat-100",
      version: 3,
      changeReason: "Added SDK v22 chapters and refreshed PDF",
      updatedAt: "2026-11-10T14:00:00.000Z",
      changes: {
        title: {
          from: "Soroban Smart Contracts — Revised",
          to: "Soroban Smart Contracts — 2nd Edition",
        },
        description: {
          from: "Original intro to Soroban.",
          to: "Updated with Soroban SDK v22 examples.",
        },
        contentDigest: { from: "sha256:v1digest", to: "sha256:v3digest" },
        storageKey: { from: "private/bucket/v2.pdf", to: "private/bucket/v3.pdf" },
        ipfsCid: { from: "bafySecretCidV1", to: "bafySecretCidV3" },
      },
    },
  ];

  it("normal path & determinism: entitled learner gets byte-identical redacted diff regardless of history order", async () => {
    const purchases = [
      {
        materialId: "mat-100",
        buyerAddress: "glearner_1",
        status: "settled",
        settlementState: "Released",
      },
    ];

    const dbA = createMockDb({
      materials: [baseMaterialV3],
      material_history: historyV3,
      purchases,
    });

    // Shuffled history + duplicate history row + different tag ordering
    const dbB = createMockDb({
      materials: [{ ...baseMaterialV3, tags: ["rust", "soroban", "stellar"] }],
      material_history: [historyV3[1], historyV3[0], { ...historyV3[0] }],
      purchases,
    });

    const auditEvents = [];
    const fixedNow = () => new Date("2026-12-21T16:00:00.000Z");

    const diffA = await getLearnerMaterialVersionDiff({
      db: dbA,
      materialId: "mat-100",
      fromVersion: 1,
      toVersion: 3,
      actor: { walletAddress: "GLEARNER_1", role: "learner" },
      now: fixedNow,
      auditSink: (ev) => auditEvents.push(ev),
    });

    const diffB = await getLearnerMaterialVersionDiff({
      db: dbB,
      materialId: "mat-100",
      fromVersion: 1,
      toVersion: 3,
      actor: { walletAddress: "glearner_1", role: "learner" },
      now: fixedNow,
    });

    assert.equal(diffA.audienceScope, "learner");
    assert.equal(diffA.isNoop, false);
    assert.equal(diffA.highestImpact, DIFF_IMPACT.CONTENT_UPDATE);
    assert.ok(diffA.diffId.startsWith("mvd_"));
    assert.equal(auditEvents.length, 1);

    // Determinism across shuffled history and tag array order
    assert.equal(diffB.diffDigest, diffA.diffDigest);
    assert.equal(diffB.diffId, diffA.diffId);
    assert.deepEqual(diffB.changes, diffA.changes);

    // Strictly redacts sensitive internal fields (storageKey, ipfsCid) from learner diff
    const changedFields = diffA.changes.map((c) => c.field);
    assert.deepEqual(changedFields, ["contentDigest", "description", "tags", "title", "usageRights"]);
    assert.ok(!changedFields.includes("storageKey"));
    assert.ok(!changedFields.includes("ipfsCid"));
    assert.equal(diffA.redactedSensitiveChangeCount, 2);

    // Verify change details
    const titleChange = diffA.changes.find((c) => c.field === "title");
    assert.equal(titleChange.changeType, DIFF_CHANGE_TYPE.MODIFIED);
    assert.equal(titleChange.before, "Soroban Smart Contracts");
    assert.equal(titleChange.after, "Soroban Smart Contracts — 2nd Edition");
    assert.equal(diffA.changeReasons.length, 2);
  });

  it("rollback-aware path: detects effective no-op when a creator reverts v2 back to v1 in v3", async () => {
    const revertedMaterial = {
      _id: "mat-revert",
      materialId: "mat-revert",
      userAddress: "gcreator_1",
      version: 3,
      title: "Original Title",
      price: 0,
      visibility: "public",
    };

    const db = createMockDb({
      materials: [revertedMaterial],
      material_history: [
        {
          materialId: "mat-revert",
          version: 2,
          changeReason: "Accidental bad title edit",
          changes: { title: { from: "Original Title", to: "Typo Title" } },
        },
        {
          materialId: "mat-revert",
          version: 3,
          changeReason: "Reverted accidental edit back to v1",
          changes: { title: { from: "Typo Title", to: "Original Title" } },
        },
      ],
    });

    // Free public material allows any authenticated learner
    const diffV1ToV3 = await getLearnerMaterialVersionDiff({
      db,
      materialId: "mat-revert",
      fromVersion: 1,
      toVersion: 3,
      actor: { walletAddress: "glearner_free", role: "learner" },
    });

    assert.equal(diffV1ToV3.isNoop, true);
    assert.equal(diffV1ToV3.revertedToEquivalentState, true);
    assert.equal(diffV1ToV3.changes.length, 0);
    assert.equal(diffV1ToV3.highestImpact, DIFF_IMPACT.NONE);

    // Reverse diff (v2 -> v1) works when allowReverse: true
    const reverseDiff = await getLearnerMaterialVersionDiff({
      db,
      materialId: "mat-revert",
      fromVersion: 2,
      toVersion: 1,
      allowReverse: true,
      actor: { walletAddress: "glearner_free", role: "learner" },
    });
    assert.equal(reverseDiff.changes.length, 1);
    assert.equal(reverseDiff.changes[0].before, "Typo Title");
    assert.equal(reverseDiff.changes[0].after, "Original Title");
  });

  it("authorization path: blocks unauthenticated, unentitled, refunded/revoked, suspended, quarantined, and learner internal-metadata escalation", async () => {
    const db = createMockDb({
      materials: [
        baseMaterialV3,
        { ...baseMaterialV3, _id: "mat-quarantined", materialId: "mat-quarantined", moderationStatus: "quarantined" },
      ],
      material_history: historyV3,
      users: [{ walletAddressLower: "gsuspended", status: "suspended" }],
      purchases: [
        { materialId: "mat-100", buyerAddress: "glearner_refunded", status: "settled", settlementState: "Refunded" },
        { materialId: "mat-100", buyerAddress: "glearner_ok", status: "settled", settlementState: "Released" },
        { materialId: "mat-100", buyerAddress: "gsuspended", status: "settled", settlementState: "Released" },
        { materialId: "mat-quarantined", buyerAddress: "glearner_ok", status: "settled", settlementState: "Released" },
      ],
    });

    // Unauthenticated -> 401
    await assert.rejects(
      () => getLearnerMaterialVersionDiff({ db, materialId: "mat-100", fromVersion: 1, actor: null }),
      (err) => err.status === 401 && err.code === "AUTH_UNAUTHENTICATED"
    );

    // Unentitled learner on paid material -> 403 ENTITLEMENT_NOT_FOUND
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db,
          materialId: "mat-100",
          fromVersion: 1,
          actor: { walletAddress: "glearner_stranger", role: "learner" },
        }),
      (err) => err.status === 403 && err.code === "ENTITLEMENT_NOT_FOUND"
    );

    // Refunded learner -> 403 ENTITLEMENT_REVOKED
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db,
          materialId: "mat-100",
          fromVersion: 1,
          actor: { walletAddress: "glearner_refunded", role: "learner" },
        }),
      (err) => err.status === 403 && err.code === "ENTITLEMENT_REVOKED"
    );

    // Suspended learner -> 403 ENTITLEMENT_REVOKED
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db,
          materialId: "mat-100",
          fromVersion: 1,
          actor: { walletAddress: "gsuspended", role: "learner" },
        }),
      (err) => err.status === 403 && err.code === "ENTITLEMENT_REVOKED"
    );

    // Quarantined material -> 403 STORAGE_QUARANTINED
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db,
          materialId: "mat-quarantined",
          fromVersion: 1,
          actor: { walletAddress: "glearner_ok", role: "learner" },
        }),
      (err) => err.status === 403 && err.code === "STORAGE_QUARANTINED"
    );

    // Learner cannot escalate to includeInternalMetadata -> 403 AUTH_FORBIDDEN
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db,
          materialId: "mat-100",
          fromVersion: 1,
          includeInternalMetadata: true,
          actor: { walletAddress: "glearner_ok", role: "learner" },
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );

    // Creator owner CAN request internal metadata
    const ownerDiff = await getLearnerMaterialVersionDiff({
      db,
      materialId: "mat-100",
      fromVersion: 1,
      toVersion: 3,
      includeInternalMetadata: true,
      actor: { walletAddress: "gcreator_1", role: "creator" },
    });
    assert.equal(ownerDiff.audienceScope, "creator");
    assert.ok(ownerDiff.changes.some((c) => c.field === "storageKey"));
  });

  it("failure path: rejects invalid versions, detects history chain gaps, and fails closed on entitlement service outage", async () => {
    const dbWithGap = createMockDb({
      materials: [baseMaterialV3],
      // Missing v2 -> gap between v3 and v1
      material_history: [historyV3[1]],
      purchases: [{ materialId: "mat-100", buyerAddress: "glearner_1", status: "settled" }],
    });

    // Invalid range (toVersion < fromVersion without allowReverse)
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db: dbWithGap,
          materialId: "mat-100",
          fromVersion: 3,
          toVersion: 1,
          actor: { walletAddress: "glearner_1", role: "learner" },
        }),
      (err) => err.status === 400 && err.code === "VALIDATION_FIELD"
    );

    // Version out of bounds
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db: dbWithGap,
          materialId: "mat-100",
          fromVersion: 1,
          toVersion: 99,
          actor: { walletAddress: "glearner_1", role: "learner" },
        }),
      (err) => err.status === 400 && err.code === "VALIDATION_FIELD"
    );

    // History chain gap fails loudly with CONFLICT_STATE and missingVersion detail
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db: dbWithGap,
          materialId: "mat-100",
          fromVersion: 1,
          toVersion: 3,
          actor: { walletAddress: "glearner_1", role: "learner" },
        }),
      (err) => err.status === 409 && err.code === "CONFLICT_STATE" && err.details.missingVersion === 2
    );

    // Unavailable entitlement backend fails closed with 503 SERVICE_UNAVAILABLE
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db: dbWithGap,
          materialId: "mat-100",
          fromVersion: 1,
          toVersion: 3,
          actor: { walletAddress: "glearner_1", role: "learner" },
          authorizeAccess: async () => ({ allowed: false, state: "unavailable", httpStatus: 503, source: "rpc-down" }),
          maxRetries: 0,
        }),
      (err) => err.status === 503 && err.code === "SERVICE_UNAVAILABLE"
    );

    // Conflicting duplicate history rows for the same version fail loudly with CONFLICT_STATE
    const dbWithConflict = createMockDb({
      materials: [baseMaterialV3],
      material_history: [
        historyV3[0],
        { ...historyV3[0], changes: { title: { from: "Tampered v1", to: "Soroban Smart Contracts — Revised" } } },
        historyV3[1],
      ],
      purchases: [{ materialId: "mat-100", buyerAddress: "glearner_1", status: "settled" }],
    });
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db: dbWithConflict,
          materialId: "mat-100",
          fromVersion: 1,
          toVersion: 3,
          actor: { walletAddress: "glearner_1", role: "learner" },
        }),
      (err) => err.status === 409 && err.code === "CONFLICT_STATE" && err.details.reason === "conflicting_history_version"
    );

    // Legacy unversioned v1 material (no version field) produces clean noop v1->v1 diff;
    // private zero-price material still requires entitlement
    const dbLegacy = createMockDb({
      materials: [
        { _id: "mat-legacy", title: "Legacy Guide", price: 0, visibility: "public" },
        { _id: "mat-private-free", title: "Invite-Only Notes", price: 0, visibility: "private" },
      ],
    });
    const legacyDiff = await getLearnerMaterialVersionDiff({
      db: dbLegacy,
      materialId: "mat-legacy",
      fromVersion: 1,
      actor: { walletAddress: "glearner_any", role: "learner" },
    });
    assert.equal(legacyDiff.currentVersion, 1);
    assert.equal(legacyDiff.isNoop, true);

    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db: dbLegacy,
          materialId: "mat-private-free",
          fromVersion: 1,
          actor: { walletAddress: "glearner_any", role: "learner" },
        }),
      (err) => err.status === 403 && err.code === "ENTITLEMENT_NOT_FOUND"
    );
  });

  it("retry path: recovers from transient DB and entitlement lookup errors without retrying non-retryable auth failures", async () => {
    const baseDb = createMockDb({
      materials: [baseMaterialV3],
      material_history: historyV3,
      purchases: [{ materialId: "mat-100", buyerAddress: "glearner_1", status: "settled" }],
    });

    let historyCalls = 0;
    let authCalls = 0;
    const flakyDb = {
      collection(name) {
        const col = baseDb.collection(name);
        if (name !== "material_history") return col;
        return {
          ...col,
          find(q) {
            historyCalls += 1;
            if (historyCalls === 1) throw new Error("transient cursor timeout");
            return col.find(q);
          },
        };
      },
    };

    const result = await getLearnerMaterialVersionDiff({
      db: flakyDb,
      materialId: "mat-100",
      fromVersion: 1,
      toVersion: 3,
      actor: { walletAddress: "glearner_1", role: "learner" },
      authorizeAccess: async () => {
        authCalls += 1;
        if (authCalls === 1) {
          return { allowed: false, state: "unavailable", httpStatus: 503, source: "transient-outage" };
        }
        return { allowed: true, state: "finalized", httpStatus: 200, source: "recovered" };
      },
      maxRetries: 2,
      retryDelayMs: 0,
      sleep: noSleep,
    });

    assert.equal(authCalls, 2);
    assert.equal(historyCalls, 2);
    assert.equal(result.retriesUsed, 2);
    assert.equal(result.changedFieldCount, 5);

    // Non-retryable 403 must NOT retry
    let deniedCalls = 0;
    await assert.rejects(
      () =>
        getLearnerMaterialVersionDiff({
          db: baseDb,
          materialId: "mat-100",
          fromVersion: 1,
          toVersion: 3,
          actor: { walletAddress: "glearner_denied", role: "learner" },
          authorizeAccess: async () => {
            deniedCalls += 1;
            return { allowed: false, state: "not_entitled", httpStatus: 403, source: "not-found" };
          },
          maxRetries: 3,
          retryDelayMs: 0,
          sleep: noSleep,
        }),
      (err) => err.status === 403
    );
    assert.equal(deniedCalls, 1);
  });
});
