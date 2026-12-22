import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DR_CACHE_VIOLATION_CODES,
  DR_READINESS_STATUS,
  verifyEntitlementCacheAfterDr,
  executeDrEntitlementCacheRebuild,
  rollbackDrEntitlementCacheRebuild,
} from "../../src/lib/ops/entitlementCacheDrVerifier.js";

const noSleep = async () => {};

function createInMemoryCollection(initial = []) {
  let docs = initial.map((d) => ({ ...d }));
  return {
    get docs() {
      return docs;
    },
    find() {
      const snapshot = docs.map((d) => ({ ...d }));
      return {
        async toArray() {
          return snapshot;
        },
        async *[Symbol.asyncIterator]() {
          for (const item of snapshot) yield item;
        },
      };
    },
    async deleteMany() {
      const deletedCount = docs.length;
      docs = [];
      return { deletedCount };
    },
    async insertMany(batch) {
      for (const item of batch) {
        docs.push({ ...item });
      }
      return { insertedCount: batch.length };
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

describe("entitlement cache rebuild verification after disaster recovery (#1198)", () => {
  it("normal path: detects DR drift/leaks, dry-runs safely, rebuilds cache, and passes post-rebuild verification idempotently", async () => {
    const db = createMockDb({
      materials: [
        { _id: "mat-1", ipfsCid: "bafyMat1" },
        { _id: "mat-2", ipfsCid: "bafyMat2" },
        { _id: "mat-3", ipfsCid: "bafyMat3" },
      ],
      purchases: [
        {
          _id: "p1",
          purchaseId: "pur-1",
          buyerAddress: "GBUYER_ONE",
          materialId: "mat-1",
          status: "settled",
          version: 2,
          updatedAt: "2026-12-01T10:00:00.000Z",
        },
        {
          _id: "p2",
          purchaseId: "pur-2",
          buyerAddress: "GBUYER_TWO",
          materialId: "mat-2",
          status: "completed",
          version: 1,
          updatedAt: "2026-12-02T10:00:00.000Z",
        },
        {
          _id: "p3",
          purchaseId: "pur-3",
          buyerAddress: "GBUYER_REFUNDED",
          materialId: "mat-3",
          status: "settled",
          version: 3,
          updatedAt: "2026-12-03T10:00:00.000Z",
        },
      ],
      refunds: [
        {
          _id: "r1",
          refundId: "ref-3",
          purchaseId: "pur-3",
          buyerAddress: "gbuyer_refunded",
          materialId: "mat-3",
          status: "settled",
          settledAt: "2026-12-04T10:00:00.000Z",
        },
      ],
      entitlement_cache: [
        // Stale cacheVersion + wrong network/contract + lagging sourceVersion for mat-1
        {
          buyerAddress: "gbuyer_one",
          materialId: "mat-1",
          active: true,
          state: "finalized",
          cacheVersion: 1,
          sourceVersion: "1",
          network: "OLD_TESTNET",
          contractId: "C_OLD",
          contentHash: "bafyOld",
        },
        // mat-2 is missing completely
        // SECURITY LEAK: refunded purchase is still active in restored cache
        {
          buyerAddress: "gbuyer_refunded",
          materialId: "mat-3",
          active: true,
          state: "finalized",
          cacheVersion: 2,
        },
        // SECURITY LEAK: extra active entitlement with no purchase
        {
          buyerAddress: "gghost_buyer",
          materialId: "mat-999",
          active: true,
          state: "finalized",
          cacheVersion: 2,
        },
      ],
    });

    const opts = {
      expectedNetwork: "PUBLIC_MAINNET",
      expectedContractId: "C_DR_ACTIVE",
      expectedCacheVersion: 2,
    };

    // 1. Verify before rebuild detects all violation classes & marks BLOCKED_SECURITY_LEAK
    const preCheck = await verifyEntitlementCacheAfterDr({
      db,
      actor: { id: "aud-1", role: "auditor" },
      ...opts,
    });
    assert.equal(preCheck.ok, false);
    assert.equal(preCheck.drReadinessStatus, DR_READINESS_STATUS.BLOCKED_SECURITY_LEAK);
    assert.equal(preCheck.hasSecurityLeak, true);
    assert.equal(preCheck.byCode[DR_CACHE_VIOLATION_CODES.REVOKED_STILL_ACTIVE], 1);
    assert.equal(preCheck.byCode[DR_CACHE_VIOLATION_CODES.EXTRA_ACTIVE_ENTITLEMENT], 1);
    assert.equal(preCheck.byCode[DR_CACHE_VIOLATION_CODES.MISSING_ENTITLEMENT], 1);
    assert.equal(preCheck.byCode[DR_CACHE_VIOLATION_CODES.STALE_CACHE_VERSION], 1);
    assert.equal(preCheck.byCode[DR_CACHE_VIOLATION_CODES.BINDING_MISMATCH], 1);
    assert.equal(preCheck.byCode[DR_CACHE_VIOLATION_CODES.STALE_SOURCE_VERSION], 1);

    // 2. Dry-run does not mutate cache
    const dry = await executeDrEntitlementCacheRebuild({
      db,
      actor: { id: "op-1", role: "operator" },
      dryRun: true,
      ...opts,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.insertedCount, 0);
    assert.equal(dry.plannedWrites, 3);
    assert.equal(db.collection("entitlement_cache").docs.length, 3);

    // 3. Execute DR rebuild + automatic post-rebuild verification
    const auditEvents = [];
    const rebuilt = await executeDrEntitlementCacheRebuild({
      db,
      actor: { id: "op-1", role: "operator" },
      dryRun: false,
      auditSink: (ev) => auditEvents.push(ev),
      ...opts,
    });

    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.drReadinessStatus, DR_READINESS_STATUS.READY);
    assert.equal(rebuilt.after.violationCount, 0);
    assert.equal(rebuilt.rolledBack, false);
    assert.equal(rebuilt.insertedCount, 3);
    assert.equal(rebuilt.after.actualDigest, rebuilt.expectedDigest);
    assert.equal(auditEvents.length, 1);
    assert.equal(auditEvents[0].action, "dr.entitlement_cache_rebuilt");

    // Verify refunded buyer is explicitly persisted as inactive/revoked, NOT active
    const refundedEntry = db
      .collection("entitlement_cache")
      .docs.find((d) => d.buyerAddress === "gbuyer_refunded");
    assert.equal(refundedEntry.active, false);
    assert.equal(refundedEntry.state, "revoked");

    // 4. Idempotent second verification passes cleanly
    const postCheck = await verifyEntitlementCacheAfterDr({
      db,
      actor: { id: "op-1", role: "operator" },
      ...opts,
    });
    assert.equal(postCheck.ok, true);
    assert.equal(postCheck.drReadinessStatus, DR_READINESS_STATUS.READY);
  });

  it("retry path: recovers from transient DB read and batch insert failures", async () => {
    const baseDb = createMockDb({
      purchases: [
        {
          purchaseId: "pur-r1",
          buyerAddress: "gbuyer_r1",
          materialId: "mat-r1",
          status: "settled",
          version: 1,
        },
      ],
      entitlement_cache: [],
    });

    let readAttempts = 0;
    let insertAttempts = 0;
    const flakyDb = {
      collection(name) {
        const col = baseDb.collection(name);
        if (name === "purchases") {
          return {
            ...col,
            find() {
              readAttempts += 1;
              if (readAttempts === 1) throw new Error("transient replica read error");
              return col.find();
            },
          };
        }
        if (name === "entitlement_cache") {
          return {
            ...col,
            async insertMany(batch) {
              insertAttempts += 1;
              if (insertAttempts === 1) throw new Error("transient write timeout");
              return col.insertMany(batch);
            },
          };
        }
        return col;
      },
    };

    const result = await executeDrEntitlementCacheRebuild({
      db: flakyDb,
      actor: "system",
      dryRun: false,
      maxRetries: 2,
      retryDelayMs: 0,
      sleep: noSleep,
    });

    assert.equal(result.ok, true);
    assert.equal(readAttempts, 2);
    assert.equal(insertAttempts, 2);
    assert.equal(result.retriesUsed, 2);
    assert.equal(baseDb.collection("entitlement_cache").docs.length, 1);
  });

  it("failure & automatic rollback path: restores pre-rebuild snapshot if insert permanently fails mid-rebuild", async () => {
    const originalCache = [
      { buyerAddress: "gbuyer_orig", materialId: "mat-orig", active: true, state: "finalized", cacheVersion: 1 },
    ];
    const baseDb = createMockDb({
      purchases: [
        { purchaseId: "p1", buyerAddress: "gbuyer_1", materialId: "mat-1", status: "settled", version: 1 },
        { purchaseId: "p2", buyerAddress: "gbuyer_2", materialId: "mat-2", status: "settled", version: 1 },
      ],
      entitlement_cache: originalCache,
    });

    let failDrRebuildInserts = true;
    const failingDb = {
      collection(name) {
        const col = baseDb.collection(name);
        if (name !== "entitlement_cache") return col;
        return {
          ...col,
          async insertMany(batch) {
            if (failDrRebuildInserts && batch.some((d) => d.source === "dr-rebuild")) {
              throw new Error("disk quota exceeded on DR node");
            }
            return col.insertMany(batch);
          },
        };
      },
    };

    const result = await executeDrEntitlementCacheRebuild({
      db: failingDb,
      actor: { id: "op-fail", role: "operator" },
      dryRun: false,
      batchSize: 1,
      rollbackOnFailure: true,
      maxRetries: 1,
      retryDelayMs: 0,
      sleep: noSleep,
    });

    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, true);
    assert.equal(result.rollbackResult.restoredCount, 1);
    assert.match(result.error, /disk quota exceeded/);
    // Pre-rebuild cache state is completely restored
    assert.equal(baseDb.collection("entitlement_cache").docs.length, 1);
    assert.equal(baseDb.collection("entitlement_cache").docs[0].buyerAddress, "gbuyer_orig");
  });

  it("post-rebuild verification failure path: automatically rolls back if concurrent drift appears during rebuild", async () => {
    const baseDb = createMockDb({
      purchases: [
        { purchaseId: "p1", buyerAddress: "gbuyer_1", materialId: "mat-1", status: "settled", version: 1 },
      ],
      entitlement_cache: [
        { buyerAddress: "gbuyer_prev", materialId: "mat-prev", active: true, state: "finalized", cacheVersion: 1 },
      ],
    });

    let findCount = 0;
    const tamperedDb = {
      collection(name) {
        const col = baseDb.collection(name);
        if (name !== "entitlement_cache") return col;
        return {
          ...col,
          find() {
            findCount += 1;
            // Second read is the mandatory post-rebuild verification check: inject rogue active entry
            if (findCount === 2) {
              const tampered = [
                ...col.docs.map((d) => ({ ...d })),
                { buyerAddress: "grogue", materialId: "mat-rogue", active: true, state: "finalized", cacheVersion: 1 },
              ];
              return {
                async toArray() {
                  return tampered;
                },
                async *[Symbol.asyncIterator]() {
                  for (const item of tampered) yield item;
                },
              };
            }
            return col.find();
          },
        };
      },
    };

    const result = await executeDrEntitlementCacheRebuild({
      db: tamperedDb,
      actor: { id: "op-verify", role: "operator" },
      dryRun: false,
      rollbackOnFailure: true,
    });

    assert.equal(result.ok, false);
    assert.equal(result.drReadinessStatus, DR_READINESS_STATUS.BLOCKED_SECURITY_LEAK);
    assert.equal(result.rolledBack, true);
    assert.equal(baseDb.collection("entitlement_cache").docs.length, 1);
    assert.equal(baseDb.collection("entitlement_cache").docs[0].buyerAddress, "gbuyer_prev");
  });

  it("manual rollback path: operator can revert a completed DR rebuild back to pre-rebuild snapshot", async () => {
    const db = createMockDb({
      purchases: [
        { purchaseId: "p1", buyerAddress: "gbuyer_new", materialId: "mat-new", status: "settled", version: 2 },
      ],
      entitlement_cache: [
        { buyerAddress: "gbuyer_old", materialId: "mat-old", active: true, state: "finalized", cacheVersion: 1 },
      ],
    });

    const rebuilt = await executeDrEntitlementCacheRebuild({
      db,
      actor: { id: "adm-1", role: "admin" },
      dryRun: false,
    });
    assert.equal(rebuilt.ok, true);
    assert.equal(db.collection("entitlement_cache").docs[0].buyerAddress, "gbuyer_new");

    const rollback = await rollbackDrEntitlementCacheRebuild({
      db,
      rollbackSnapshot: rebuilt.rollbackSnapshot,
      actor: { id: "adm-1", role: "admin" },
      reason: "downstream canary error rate spike",
    });

    assert.equal(rollback.ok, true);
    assert.equal(rollback.restoredCount, 1);
    assert.equal(db.collection("entitlement_cache").docs.length, 1);
    assert.equal(db.collection("entitlement_cache").docs[0].buyerAddress, "gbuyer_old");
  });

  it("authorization path: fails closed for unauthenticated actors, learners, creators, and read-only auditors on rebuild/rollback", async () => {
    let dbAccessed = false;
    const guardDb = {
      collection() {
        dbAccessed = true;
        return createInMemoryCollection();
      },
    };

    await assert.rejects(
      () => verifyEntitlementCacheAfterDr({ db: guardDb, actor: null }),
      (err) => err.status === 401 && err.code === "AUTH_UNAUTHENTICATED"
    );

    for (const actor of [{ id: "l1", role: "learner" }, { id: "c1", role: "creator" }]) {
      await assert.rejects(
        () => verifyEntitlementCacheAfterDr({ db: guardDb, actor }),
        (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
      );
      await assert.rejects(
        () => executeDrEntitlementCacheRebuild({ db: guardDb, actor }),
        (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
      );
    }

    // Auditor cannot execute rebuild or rollback
    await assert.rejects(
      () => executeDrEntitlementCacheRebuild({ db: guardDb, actor: { id: "aud-1", role: "auditor" } }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );
    await assert.rejects(
      () =>
        rollbackDrEntitlementCacheRebuild({
          db: guardDb,
          rollbackSnapshot: { entries: [] },
          actor: { id: "aud-1", role: "auditor" },
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );

    assert.equal(dbAccessed, false);
  });
});
