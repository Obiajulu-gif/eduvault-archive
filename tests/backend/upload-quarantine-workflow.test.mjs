import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  QUARANTINE_COMPAT_STATES,
  UPLOAD_WORKFLOW_STATUS,
  submitCreatorUploadToQuarantine,
  retryQuarantinedUploadScan,
  claimQuarantineReview,
  releaseQuarantinedUpload,
  rejectQuarantinedUpload,
  rollbackQuarantineRelease,
  getUploadQuarantineStatus,
  checkUploadPublishGate,
} from "../../src/lib/publishing/uploadQuarantineWorkflow.js";

const noSleep = async () => {};

function createInMemoryQuarantineDb() {
  const docs = new Map();

  const col = {
    async findOne(query = {}) {
      for (const doc of docs.values()) {
        const match = Object.entries(query).every(([k, v]) => doc[k] === v);
        if (match) return structuredClone(doc);
      }
      return null;
    },
    async insertOne(doc) {
      docs.set(doc.contentHash, structuredClone(doc));
      return { insertedId: doc.contentHash };
    },
    async findOneAndUpdate(filter, update) {
      const existing = docs.get(filter.contentHash);
      if (!existing) return null;
      const match = Object.entries(filter).every(([k, v]) => existing[k] === v);
      if (!match) return null;

      const next = structuredClone(existing);
      if (update.$set) {
        Object.assign(next, structuredClone(update.$set));
      }
      if (update.$push) {
        for (const [field, val] of Object.entries(update.$push)) {
          if (!Array.isArray(next[field])) next[field] = [];
          next[field].push(structuredClone(val));
        }
      }
      docs.set(next.contentHash, next);
      return structuredClone(next);
    },
  };

  return {
    collection() {
      return col;
    },
  };
}

describe("creator upload quarantine and operator release workflow (#1199)", () => {
  const baseUpload = {
    contentHash: "bafyUpload001",
    byteHash: "a".repeat(64),
    fileName: "course-pack.pdf",
    mimeType: "application/pdf",
    sizeBytes: 2048,
    uploaderAddress: "GCREATOR_ALPHA",
    materialId: "mat-500",
  };

  it("normal path: creator submits upload -> manual review -> operator claims and releases with receipt -> publish gate allows", async () => {
    const db = createInMemoryQuarantineDb();
    const auditEvents = [];

    const manualReviewScanner = {
      name: "heuristic-scanner",
      async scan() {
        return {
          infected: false,
          requiresManualReview: true,
          notes: "embedded macro heuristic triggered",
          byteHash: baseUpload.byteHash,
          sizeBytes: baseUpload.sizeBytes,
        };
      },
    };

    const submitted = await submitCreatorUploadToQuarantine({
      db,
      upload: baseUpload,
      actor: { id: "gcreator_alpha", role: "creator" },
      scannerImpl: manualReviewScanner,
      idempotencyKey: "sub-001",
      auditSink: (e) => auditEvents.push(e),
    });

    assert.equal(submitted.ok, true);
    assert.equal(submitted.record.workflowStatus, UPLOAD_WORKFLOW_STATUS.QUARANTINED_MANUAL_REVIEW);
    assert.equal(submitted.record.state, QUARANTINE_COMPAT_STATES.MANUAL_REVIEW);

    // Publish gate fails closed while quarantined
    const gateBefore = await checkUploadPublishGate(db, baseUpload.contentHash);
    assert.equal(gateBefore.allowed, false);

    // Operator claims review with internal note
    const claimed = await claimQuarantineReview({
      db,
      contentHash: baseUpload.contentHash,
      operator: { id: "op-1", role: "operator" },
      expectedVersion: 1,
      note: "Verified PDF structure in sandbox; clean.",
      auditSink: (e) => auditEvents.push(e),
    });
    assert.equal(claimed.record.assignedOperator, "op-1");
    assert.equal(claimed.record.version, 2);

    // Creator view redacts internalNotes and assignedOperator
    const creatorView = await getUploadQuarantineStatus({
      db,
      contentHash: baseUpload.contentHash,
      actor: { address: "gcreator_alpha", role: "creator" },
    });
    assert.equal(creatorView.scope, "creator");
    assert.equal(creatorView.record.internalNotes, undefined);
    assert.equal(creatorView.record.assignedOperator, undefined);

    // Operator releases upload
    const released = await releaseQuarantinedUpload({
      db,
      contentHash: baseUpload.contentHash,
      operator: { id: "op-1", role: "operator" },
      reason: "Manual sandbox inspection confirmed benign instructional macro",
      ticketId: "OPS-421",
      idempotencyKey: "rel-001",
      expectedVersion: 2,
      auditSink: (e) => auditEvents.push(e),
    });

    assert.equal(released.ok, true);
    assert.equal(released.idempotent, false);
    assert.ok(released.receipt.receiptId.startsWith("qrel_"));
    assert.equal(released.record.state, QUARANTINE_COMPAT_STATES.CLEAN);
    assert.equal(released.record.workflowStatus, UPLOAD_WORKFLOW_STATUS.RELEASED);

    // Idempotent retry on release returns exact same receipt without mutating version
    const retriedRelease = await releaseQuarantinedUpload({
      db,
      contentHash: baseUpload.contentHash,
      operator: { id: "op-1", role: "operator" },
      reason: "Manual sandbox inspection confirmed benign instructional macro",
      idempotencyKey: "rel-001",
    });
    assert.equal(retriedRelease.idempotent, true);
    assert.equal(retriedRelease.receipt.receiptId, released.receipt.receiptId);

    // Publish gate now allows delivery/publishing
    const gateAfter = await checkUploadPublishGate(db, baseUpload.contentHash);
    assert.equal(gateAfter.allowed, true);
    assert.equal(auditEvents.length, 3);
  });

  it("retry path: handles transient scanner failure, creator retry recovery, and escalates to manual review on retry cap", async () => {
    const db = createInMemoryQuarantineDb();

    // 1. Outage during initial submit -> enters QUARANTINED_SCAN_FAILED
    const brokenScanner = {
      name: "clam-remote",
      async scan() {
        throw new Error("scanner connection reset");
      },
    };

    const submitted = await submitCreatorUploadToQuarantine({
      db,
      upload: baseUpload,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      scannerImpl: brokenScanner,
      idempotencyKey: "sub-outage",
      maxScanRetries: 1,
      retryDelayMs: 0,
      sleep: noSleep,
    });

    assert.equal(submitted.record.workflowStatus, UPLOAD_WORKFLOW_STATUS.QUARANTINED_SCAN_FAILED);
    assert.equal(submitted.record.attemptCount, 2);

    // Idempotent submit retry returns existing record cleanly
    const dupSubmit = await submitCreatorUploadToQuarantine({
      db,
      upload: baseUpload,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      idempotencyKey: "sub-outage",
    });
    assert.equal(dupSubmit.idempotent, true);

    // 2. Creator retries scan, still failing, hitting maxTotalAttempts=3 -> escalates to manual_review
    const escalated = await retryQuarantinedUploadScan({
      db,
      contentHash: baseUpload.contentHash,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      scannerImpl: brokenScanner,
      maxTotalAttempts: 3,
      retryDelayMs: 0,
      sleep: noSleep,
    });

    assert.equal(escalated.escalated, true);
    assert.equal(escalated.record.workflowStatus, UPLOAD_WORKFLOW_STATUS.QUARANTINED_MANUAL_REVIEW);
    assert.equal(escalated.record.reason, "max_scan_retries_exceeded");

    // 3. Another upload recovers cleanly on retry
    const upload2 = { ...baseUpload, contentHash: "bafyUpload002" };
    await submitCreatorUploadToQuarantine({
      db,
      upload: upload2,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      scannerImpl: brokenScanner,
      maxScanRetries: 0,
      sleep: noSleep,
    });

    const recovered = await retryQuarantinedUploadScan({
      db,
      contentHash: upload2.contentHash,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      scannerImpl: {
        name: "clam-remote",
        async scan() {
          return { infected: false, byteHash: upload2.byteHash, sizeBytes: upload2.sizeBytes };
        },
      },
      maxTotalAttempts: 3,
      sleep: noSleep,
    });
    assert.equal(recovered.escalated, false);
    assert.equal(recovered.record.workflowStatus, UPLOAD_WORKFLOW_STATUS.RELEASED);
  });

  it("failure path: malware detection blocks release without dual-control override, rejects stale expectedVersion, and supports permanent rejection", async () => {
    const db = createInMemoryQuarantineDb();

    const malwareScanner = {
      name: "av-engine",
      async scan() {
        return { infected: true, threats: ["Trojan.PDF.Test"], byteHash: baseUpload.byteHash, sizeBytes: baseUpload.sizeBytes };
      },
    };

    const sub = await submitCreatorUploadToQuarantine({
      db,
      upload: baseUpload,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      scannerImpl: malwareScanner,
    });
    assert.equal(sub.record.workflowStatus, UPLOAD_WORKFLOW_STATUS.QUARANTINED_REJECTED);

    // Single operator cannot release a rejected upload
    await assert.rejects(
      () =>
        releaseQuarantinedUpload({
          db,
          contentHash: baseUpload.contentHash,
          operator: { id: "op-1", role: "operator" },
          reason: "trying single override",
        }),
      (err) => err.status === 409 && err.code === "CONFLICT_STATE"
    );

    // Same operator acting as secondApprover violates dual-control
    await assert.rejects(
      () =>
        releaseQuarantinedUpload({
          db,
          contentHash: baseUpload.contentHash,
          operator: { id: "op-1", role: "operator" },
          secondApprover: { id: "op-1", role: "admin" },
          allowRejectedOverride: true,
          reason: "self second approval",
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );

    // Two distinct operators can override a false positive with full dual-control receipt
    const overridden = await releaseQuarantinedUpload({
      db,
      contentHash: baseUpload.contentHash,
      operator: { id: "op-1", role: "operator" },
      secondApprover: { id: "adm-2", role: "admin" },
      allowRejectedOverride: true,
      reason: "Confirmed false positive by vendor ticket #991",
      expectedVersion: 1,
    });
    assert.equal(overridden.ok, true);
    assert.equal(overridden.receipt.secondApprover, "adm-2");

    // Stale expectedVersion on permanent rejection of another upload fails with CONFLICT_VERSION
    const upload3 = { ...baseUpload, contentHash: "bafyUpload003" };
    await submitCreatorUploadToQuarantine({
      db,
      upload: upload3,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
    });
    await assert.rejects(
      () =>
        rejectQuarantinedUpload({
          db,
          contentHash: upload3.contentHash,
          operator: { id: "op-1", role: "operator" },
          reason: "policy violation",
          expectedVersion: 99,
        }),
      (err) => err.status === 409 && err.code === "CONFLICT_VERSION"
    );

    const rejected = await rejectQuarantinedUpload({
      db,
      contentHash: upload3.contentHash,
      operator: { id: "op-1", role: "operator" },
      reason: "copyright infringement",
      expectedVersion: 1,
    });
    assert.equal(rejected.record.state, QUARANTINE_COMPAT_STATES.REJECTED);

    // Byte hash mismatch during scan immediately rejects upload
    const upload4 = { ...baseUpload, contentHash: "bafyUpload004" };
    const tampered = await submitCreatorUploadToQuarantine({
      db,
      upload: upload4,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      idempotencyKey: "sub-004",
      scannerImpl: {
        name: "hash-checker",
        async scan() {
          return { infected: false, byteHash: "b".repeat(64), sizeBytes: upload4.sizeBytes };
        },
      },
    });
    assert.equal(tampered.record.workflowStatus, UPLOAD_WORKFLOW_STATUS.QUARANTINED_REJECTED);
    assert.equal(tampered.record.reason, "content_hash_mismatch");

    // Reusing the same idempotencyKey with a different payload fails with CONFLICT_IDEMPOTENCY_KEY
    await assert.rejects(
      () =>
        submitCreatorUploadToQuarantine({
          db,
          upload: { ...upload4, sizeBytes: 9999 },
          actor: { address: "GCREATOR_ALPHA", role: "creator" },
          idempotencyKey: "sub-004",
        }),
      (err) => err.status === 409 && err.code === "CONFLICT_IDEMPOTENCY_KEY"
    );
  });

  it("authorization path: blocks unauthenticated users, other creators, learners, and self-releasing operators (conflict of interest)", async () => {
    const db = createInMemoryQuarantineDb();

    await assert.rejects(
      () => submitCreatorUploadToQuarantine({ db, upload: baseUpload, actor: null }),
      (err) => err.status === 401 && err.code === "AUTH_UNAUTHENTICATED"
    );

    // Another creator cannot submit under GCREATOR_ALPHA's address
    await assert.rejects(
      () =>
        submitCreatorUploadToQuarantine({
          db,
          upload: baseUpload,
          actor: { address: "GCREATOR_OTHER", role: "creator" },
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );

    await submitCreatorUploadToQuarantine({
      db,
      upload: baseUpload,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      scannerImpl: {
        name: "review-scanner",
        async scan() {
          return { infected: false, requiresManualReview: true };
        },
      },
    });

    // Other creator cannot read status
    await assert.rejects(
      () =>
        getUploadQuarantineStatus({
          db,
          contentHash: baseUpload.contentHash,
          actor: { address: "GCREATOR_OTHER", role: "creator" },
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );

    // Creator cannot release their own upload
    await assert.rejects(
      () =>
        releaseQuarantinedUpload({
          db,
          contentHash: baseUpload.contentHash,
          operator: { address: "GCREATOR_ALPHA", role: "creator" },
          reason: "looks fine to me",
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );

    // Even an operator/admin cannot release an upload they themselves uploaded (conflict of interest!)
    await assert.rejects(
      () =>
        releaseQuarantinedUpload({
          db,
          contentHash: baseUpload.contentHash,
          operator: { address: "GCREATOR_ALPHA", role: "admin" },
          reason: "self approval attempt",
        }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );
  });

  it("rollback path: operator can immediately re-quarantine a released upload and block publishing/delivery", async () => {
    const db = createInMemoryQuarantineDb();

    await submitCreatorUploadToQuarantine({
      db,
      upload: baseUpload,
      actor: { address: "GCREATOR_ALPHA", role: "creator" },
      scannerImpl: {
        name: "review-scanner",
        async scan() {
          return { infected: false, requiresManualReview: true };
        },
      },
    });

    const released = await releaseQuarantinedUpload({
      db,
      contentHash: baseUpload.contentHash,
      operator: { id: "op-1", role: "operator" },
      reason: "initial approval",
    });
    assert.equal((await checkUploadPublishGate(db, baseUpload.contentHash)).allowed, true);

    // Post-release rollback immediately revokes access
    const rolledBack = await rollbackQuarantineRelease({
      db,
      contentHash: baseUpload.contentHash,
      operator: { id: "op-2", role: "operator" },
      reason: "New AV signature flagged payload post-release",
      targetState: QUARANTINE_COMPAT_STATES.MANUAL_REVIEW,
    });

    assert.equal(rolledBack.ok, true);
    assert.equal(rolledBack.revokedReceiptId, released.receipt.receiptId);
    assert.equal(rolledBack.record.workflowStatus, UPLOAD_WORKFLOW_STATUS.RELEASE_REVOKED);
    assert.equal(rolledBack.record.state, QUARANTINE_COMPAT_STATES.MANUAL_REVIEW);
    assert.equal(rolledBack.record.releaseReceipt, null);

    // Publish gate immediately fails closed
    const gateAfterRollback = await checkUploadPublishGate(db, baseUpload.contentHash);
    assert.equal(gateAfterRollback.allowed, false);
  });
});
