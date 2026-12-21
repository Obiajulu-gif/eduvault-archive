import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ENTITLEMENT_HISTORY_VIOLATION_CODES,
  verifyLearnerEntitlementHistoryRestore,
  rollbackEntitlementHistoryVerificationCheckpoint,
} from "../../src/lib/ops/entitlementHistoryRestoreVerifier.js";

const noSleep = async () => {};

function createInMemoryCollection(initial = []) {
  const docs = [...initial];
  return {
    docs,
    find(query = {}) {
      const matched = docs.filter((doc) =>
        Object.entries(query).every(([k, v]) => doc[k] === v)
      );
      return {
        async toArray() {
          return matched.map((d) => ({ ...d }));
        },
        async *[Symbol.asyncIterator]() {
          for (const d of matched) yield { ...d };
        },
      };
    },
    async findOne(query = {}) {
      const found = docs.find((doc) =>
        Object.entries(query).every(([k, v]) => doc[k] === v)
      );
      return found ? { ...found } : null;
    },
    async insertOne(doc) {
      docs.push({ ...doc });
      return { insertedId: doc._id ?? doc.checkpointId };
    },
    async updateOne(filter, update) {
      const idx = docs.findIndex((doc) =>
        Object.entries(filter).every(([k, v]) => doc[k] === v)
      );
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) {
        docs[idx] = { ...docs[idx], ...update.$set };
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
}

function createMockDb(seed = {}) {
  const collections = new Map();
  for (const [name, rows] of Object.entries(seed)) {
    collections.set(name, createInMemoryCollection(rows));
  }
  return {
    collection(name) {
      if (!collections.has(name)) {
        collections.set(name, createInMemoryCollection());
      }
      return collections.get(name);
    },
  };
}

describe("deterministic restore verification for learner entitlement history (#1197)", () => {
  it("normal path: verifies consistent history and produces bit-identical digests regardless of input order", async () => {
    const purchasesA = [
      {
        _id: "p1",
        purchaseId: "pur-1",
        buyerAddress: "GLEARNER_ONE",
        materialId: "mat-101",
        status: "settled",
        purchasedAt: "2026-10-01T10:00:00.000Z",
      },
      {
        _id: "p2",
        purchaseId: "pur-2",
        buyerAddress: "GLEARNER_TWO",
        materialId: "mat-202",
        status: "confirmed",
        purchasedAt: "2026-10-02T12:00:00.000Z",
      },
    ];
    const refundsA = [
      {
        _id: "r1",
        refundId: "ref-2",
        purchaseId: "pur-2",
        buyerAddress: "glearner_two",
        materialId: "mat-202",
        status: "settled",
        settledAt: "2026-10-03T09:30:00.000Z",
      },
    ];
    const cacheA = [
      { buyerAddress: "glearner_one", materialId: "mat-101", active: true, state: "finalized" },
      { buyerAddress: "glearner_two", materialId: "mat-202", active: false, state: "revoked" },
    ];
    const historyA = [
      {
        eventId: "ev-0",
        buyerAddress: "GLEARNER_ONE",
        materialId: "mat-101",
        eventType: "provisional",
        effectiveAt: "2026-10-01T09:59:00.000Z",
        sequence: 0,
      },
      {
        eventId: "ev-1",
        buyerAddress: "glearner_one",
        materialId: "mat-101",
        eventType: "finalized",
        effectiveAt: "2026-10-01T10:00:00.000Z",
        sequence: 1,
      },
    ];

    const dbA = createMockDb({
      purchases: purchasesA,
      refunds: refundsA,
      entitlement_cache: cacheA,
      entitlement_history: historyA,
    });

    // Shuffled order + duplicate replay row + different casing
    const dbB = createMockDb({
      purchases: [...purchasesA].reverse(),
      refunds: [...refundsA, { ...refundsA[0] }],
      entitlement_cache: [...cacheA].reverse(),
      entitlement_history: [historyA[1], historyA[0], { ...historyA[0] }],
    });

    const fixedNow = () => new Date("2026-12-21T15:00:00.000Z");
    const auditEvents = [];

    const reportA = await verifyLearnerEntitlementHistoryRestore({
      db: dbA,
      actor: { id: "op-1", role: "operator" },
      now: fixedNow,
      auditSink: (ev) => auditEvents.push(ev),
    });

    const reportB = await verifyLearnerEntitlementHistoryRestore({
      db: dbB,
      actor: { id: "op-1", role: "operator" },
      baselineDigest: reportA.historyDigest,
      expectedLearnerDigests: reportA.learnerDigests,
      now: fixedNow,
    });

    assert.equal(reportA.ok, true);
    assert.equal(reportA.promotionAllowed, true);
    assert.equal(reportA.violationCount, 0);
    assert.equal(reportA.expectedActiveCount, 1);
    assert.equal(reportA.terminallyRevokedCount, 1);
    assert.equal(reportA.repairPlan.length, 0);
    assert.equal(auditEvents.length, 1);
    assert.equal(auditEvents[0].action, "restore.entitlement_history_verified");

    // Strict determinism across shuffled / duplicated restore sets
    assert.equal(reportB.ok, true);
    assert.equal(reportB.historyDigest, reportA.historyDigest);
    assert.equal(reportB.verificationId, reportA.verificationId);
    assert.deepEqual(reportB.learnerDigests, reportA.learnerDigests);
  });

  it("failure path: detects orphan revocation, out-of-order timeline, sequence gap, active-after-revocation leak, and baseline mismatch", async () => {
    const db = createMockDb({
      purchases: [
        {
          purchaseId: "pur-bad-order",
          buyerAddress: "glearner_a",
          materialId: "mat-1",
          status: "settled",
          purchasedAt: "2026-10-05T10:00:00.000Z",
        },
        {
          purchaseId: "pur-missing-cache",
          buyerAddress: "glearner_c",
          materialId: "mat-3",
          status: "completed",
          purchasedAt: "2026-10-01T10:00:00.000Z",
        },
      ],
      refunds: [
        // Refund timestamp earlier than purchase timestamp -> TIMELINE_OUT_OF_ORDER
        {
          refundId: "ref-early",
          purchaseId: "pur-bad-order",
          buyerAddress: "glearner_a",
          materialId: "mat-1",
          status: "settled",
          settledAt: "2026-10-04T10:00:00.000Z",
        },
        // Refund with no purchase -> ORPHAN_REVOCATION
        {
          refundId: "ref-orphan",
          purchaseId: "pur-none",
          buyerAddress: "glearner_b",
          materialId: "mat-2",
          status: "settled",
          settledAt: "2026-10-06T10:00:00.000Z",
        },
      ],
      entitlement_cache: [
        // Security leak: learner_a was refunded yet cache still shows active
        { buyerAddress: "glearner_a", materialId: "mat-1", active: true, state: "finalized" },
      ],
      entitlement_history: [
        // Sequence gap: starts at 1 instead of 0
        {
          eventId: "ev-gap",
          buyerAddress: "glearner_c",
          materialId: "mat-3",
          eventType: "granted",
          effectiveAt: "2026-10-01T10:00:00.000Z",
          sequence: 1,
        },
        // Malformed row: missing materialId
        {
          eventId: "ev-bad",
          buyerAddress: "glearner_d",
          eventType: "granted",
          effectiveAt: "2026-10-01T10:00:00.000Z",
        },
      ],
    });

    const report = await verifyLearnerEntitlementHistoryRestore({
      db,
      actor: { id: "auditor-1", role: "auditor" },
      baselineDigest: "0".repeat(64),
    });

    assert.equal(report.ok, false);
    assert.equal(report.promotionAllowed, false);

    const codes = new Set(report.violations.map((v) => v.code));
    assert.ok(codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.TIMELINE_OUT_OF_ORDER));
    assert.ok(codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.ORPHAN_REVOCATION));
    assert.ok(codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.ACTIVE_AFTER_TERMINAL_REVOCATION));
    assert.ok(codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.MISSING_ACTIVE_ENTITLEMENT));
    assert.ok(codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.HISTORY_SEQUENCE_GAP));
    assert.ok(codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.MALFORMED_HISTORY_RECORD));
    assert.ok(codes.has(ENTITLEMENT_HISTORY_VIOLATION_CODES.HISTORY_BASELINE_DIGEST_MISMATCH));

    // Repair plan must include both cache rebuild and non-destructive history investigation
    const planCodes = new Set(report.repairPlan.map((step) => step.code));
    assert.ok(planCodes.has("rebuild_entitlement_cache"));
    assert.ok(planCodes.has("halt_cutover_and_re_restore_snapshot"));
    assert.ok(planCodes.has("quarantine_restore_and_audit_history"));
  });

  it("retry path: recovers from transient DB read errors and supports idempotent checkpoint replays", async () => {
    const baseDb = createMockDb({
      purchases: [
        {
          purchaseId: "pur-retry",
          buyerAddress: "glearner_retry",
          materialId: "mat-9",
          status: "settled",
          purchasedAt: "2026-11-01T00:00:00.000Z",
        },
      ],
      entitlement_cache: [
        { buyerAddress: "glearner_retry", materialId: "mat-9", active: true, state: "finalized" },
      ],
    });

    let purchaseReadAttempts = 0;
    const flakyDb = {
      collection(name) {
        const col = baseDb.collection(name);
        if (name !== "purchases") return col;
        return {
          ...col,
          find(q) {
            purchaseReadAttempts += 1;
            if (purchaseReadAttempts === 1) {
              throw new Error("transient primary failover");
            }
            return col.find(q);
          },
        };
      },
    };

    const first = await verifyLearnerEntitlementHistoryRestore({
      db: flakyDb,
      actor: { id: "op-2", role: "operator" },
      persistCheckpoint: true,
      idempotencyKey: "restore-run-2026-12-21",
      maxRetries: 2,
      retryDelayMs: 0,
      sleep: noSleep,
    });

    assert.equal(first.ok, true);
    assert.equal(first.retriesUsed, 1);
    assert.equal(first.idempotentReplay, false);
    assert.ok(first.checkpointId);

    // Retry with the same idempotencyKey returns cached checkpoint without re-reading
    const second = await verifyLearnerEntitlementHistoryRestore({
      db: flakyDb,
      actor: { id: "op-2", role: "operator" },
      persistCheckpoint: true,
      idempotencyKey: "restore-run-2026-12-21",
      maxRetries: 0,
      sleep: noSleep,
    });

    assert.equal(second.idempotentReplay, true);
    assert.equal(second.checkpointId, first.checkpointId);
    assert.equal(second.historyDigest, first.historyDigest);
    assert.equal(purchaseReadAttempts, 2); // did not trigger a third read
  });

  it("authorization path: fails closed for unauthenticated or non-privileged actors", async () => {
    let dbTouched = false;
    const guardDb = {
      collection() {
        dbTouched = true;
        return createInMemoryCollection();
      },
    };

    await assert.rejects(
      () => verifyLearnerEntitlementHistoryRestore({ db: guardDb, actor: null }),
      (err) => err.status === 401 && err.code === "AUTH_UNAUTHENTICATED"
    );

    for (const actor of [{ id: "u1", role: "learner" }, { id: "c1", role: "creator" }, "anonymous"]) {
      await assert.rejects(
        () => verifyLearnerEntitlementHistoryRestore({ db: guardDb, actor }),
        (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
      );
    }

    // Custom authorize override rejecting an admin still fails closed
    await assert.rejects(
      () =>
        verifyLearnerEntitlementHistoryRestore({
          db: guardDb,
          actor: { id: "adm-1", role: "admin" },
          authorize: () => false,
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );

    assert.equal(dbTouched, false);
  });

  it("rollback path: allows operator/admin to invalidate verification checkpoint and rejects auditor rollback", async () => {
    const db = createMockDb({
      purchases: [
        {
          purchaseId: "pur-rb",
          buyerAddress: "glearner_rb",
          materialId: "mat-rb",
          status: "settled",
          purchasedAt: "2026-11-10T00:00:00.000Z",
        },
      ],
      entitlement_cache: [
        { buyerAddress: "glearner_rb", materialId: "mat-rb", active: true, state: "finalized" },
      ],
    });

    const verified = await verifyLearnerEntitlementHistoryRestore({
      db,
      actor: { id: "op-rb", role: "operator" },
      persistCheckpoint: true,
      idempotencyKey: "run-rb-1",
    });
    assert.equal(verified.ok, true);

    // Auditor can verify but cannot roll back a checkpoint
    await assert.rejects(
      () =>
        rollbackEntitlementHistoryVerificationCheckpoint({
          db,
          checkpointId: verified.checkpointId,
          actor: { id: "aud-1", role: "auditor" },
          reason: "attempted by read-only role",
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );

    const auditEvents = [];
    const rb1 = await rollbackEntitlementHistoryVerificationCheckpoint({
      db,
      checkpointId: verified.checkpointId,
      actor: { id: "adm-rb", role: "admin" },
      reason: "post-restore smoke test failed",
      auditSink: (ev) => auditEvents.push(ev),
    });

    assert.equal(rb1.ok, true);
    assert.equal(rb1.idempotent, false);
    assert.equal(rb1.rollbackReason, "post-restore smoke test failed");
    assert.equal(auditEvents.length, 1);

    // Second rollback is safely idempotent
    const rb2 = await rollbackEntitlementHistoryVerificationCheckpoint({
      db,
      checkpointId: verified.checkpointId,
      actor: { id: "adm-rb", role: "admin" },
    });
    assert.equal(rb2.ok, true);
    assert.equal(rb2.idempotent, true);
  });
});
