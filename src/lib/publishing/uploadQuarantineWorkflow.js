/**
 * Creator upload quarantine and operator release workflow (Issue #1199).
 *
 * Extends the low-level quarantine collection (`quarantine`) with a complete,
 * fail-closed vertical slice covering:
 * - Creator upload submission into quarantine with idempotency & initial scan
 * - Bounded scan retries with automatic escalation to manual review
 * - Operator review claiming, release (with conflict-of-interest & dual-control
 *   guards + deterministic release receipt), and permanent rejection
 * - Immediate rollback / re-quarantine of an erroneously released upload
 * - Role-scoped status views (creators see safe status; operators see forensic
 *   review metadata)
 *
 * Preserves existing `quarantine` collection contracts (`state`: pending | clean
 * | rejected | manual_review | timeout | scanner_unavailable) so existing
 * consumers like `verifyMaterialNotQuarantined` continue to work without change.
 */

import crypto from "node:crypto";
import { canonicalize } from "../canonical.js";
import { AppError } from "../errors/AppError.js";

export const UPLOAD_QUARANTINE_COLLECTION = "quarantine";

export const QUARANTINE_COMPAT_STATES = Object.freeze({
  PENDING: "pending",
  CLEAN: "clean",
  REJECTED: "rejected",
  MANUAL_REVIEW: "manual_review",
  TIMEOUT: "timeout",
  SCANNER_UNAVAILABLE: "scanner_unavailable",
});

export const UPLOAD_WORKFLOW_STATUS = Object.freeze({
  QUARANTINED_PENDING_SCAN: "quarantined_pending_scan",
  QUARANTINED_MANUAL_REVIEW: "quarantined_manual_review",
  QUARANTINED_SCAN_FAILED: "quarantined_scan_failed",
  QUARANTINED_REJECTED: "quarantined_rejected",
  RELEASED: "released",
  RELEASE_REVOKED: "release_revoked",
});

export const OPERATOR_ROLES = Object.freeze(["operator", "admin"]);
export const CREATOR_ROLES = Object.freeze(["creator", "operator", "admin"]);

const RETRYABLE_WORKFLOW_STATUSES = new Set([
  UPLOAD_WORKFLOW_STATUS.QUARANTINED_PENDING_SCAN,
  UPLOAD_WORKFLOW_STATUS.QUARANTINED_SCAN_FAILED,
]);

const OPERATOR_RELEASABLE_STATUSES = new Set([
  UPLOAD_WORKFLOW_STATUS.QUARANTINED_MANUAL_REVIEW,
  UPLOAD_WORKFLOW_STATUS.QUARANTINED_SCAN_FAILED,
  UPLOAD_WORKFLOW_STATUS.RELEASE_REVOKED,
]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function normalizeAddress(value) {
  return String(value ?? "").trim().toLowerCase();
}

function actorIdentifier(actor) {
  if (!actor) return "";
  if (typeof actor === "string") return actor.trim().toLowerCase();
  return normalizeAddress(actor.address || actor.walletAddress || actor.id);
}

function actorRole(actor) {
  if (!actor) return "";
  if (typeof actor === "string") return actor.trim().toLowerCase();
  return String(actor.role || "").trim().toLowerCase();
}

/**
 * Fail-closed authorization check for upload quarantine workflow actions.
 * Enforces creator ownership on submit/read/retry, operator RBAC on review/release/
 * reject/rollback, and conflict-of-interest guards preventing self-approval.
 */
export function authorizeUploadQuarantineAction({
  actor,
  action,
  record = null,
  uploaderAddress = null,
  authorize,
} = {}) {
  if (!actor || (typeof actor === "object" && !actor.role && !actor.id && !actor.address && !actor.walletAddress)) {
    throw new AppError("AUTH_UNAUTHENTICATED", {
      message: "Authentication is required for upload quarantine workflow actions.",
      details: { action },
    });
  }

  if (typeof authorize === "function") {
    const allowed = authorize({ actor, action, record });
    if (!allowed) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Actor is not authorized for this quarantine workflow action.",
        details: { action },
      });
    }
  }

  const role = actorRole(actor);
  const actorId = actorIdentifier(actor);
  const owner = normalizeAddress(record?.uploaderAddress ?? uploaderAddress);

  if (action === "submit") {
    if (!CREATOR_ROLES.includes(role)) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Only creators or operators may submit uploads to quarantine.",
        details: { action, role },
      });
    }
    if (role === "creator" && owner && actorId && actorId !== owner) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Creators can only submit uploads for their own wallet address.",
        details: { action, reason: "uploader_mismatch" },
      });
    }
    return { authorized: true, role, actorId };
  }

  if (action === "read" || action === "retry_scan") {
    if (OPERATOR_ROLES.includes(role)) {
      return { authorized: true, role, actorId, isOperator: true };
    }
    if (role === "creator" && owner && actorId && actorId === owner) {
      return { authorized: true, role, actorId, isOperator: false };
    }
    throw new AppError("AUTH_FORBIDDEN", {
      message: "You do not have permission to access or retry this quarantined upload.",
      details: { action, role },
    });
  }

  if (action === "claim_review" || action === "release" || action === "reject" || action === "rollback_release") {
    if (!OPERATOR_ROLES.includes(role)) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Operator or admin role is required for quarantine disposition actions.",
        details: { action, role, requiredRoles: OPERATOR_ROLES },
      });
    }
    // Conflict-of-interest guard: an operator cannot approve/reject/claim their own upload
    if (action !== "rollback_release" && owner && actorId && actorId === owner) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Conflict of interest: operators cannot review or release their own upload.",
        details: { action, reason: "conflict_of_interest_self_review" },
      });
    }
    return { authorized: true, role, actorId, isOperator: true };
  }

  throw new AppError("AUTH_FORBIDDEN", {
    message: "Unknown quarantine workflow action.",
    details: { action },
  });
}

function buildReleaseReceipt({ contentHash, byteHash, releasedBy, secondApprover = null, reason, ticketId = null, releasedAt }) {
  const payload = {
    contentHash,
    byteHash: byteHash || null,
    releasedBy,
    secondApprover: secondApprover || null,
    reason,
    ticketId: ticketId || null,
    releasedAt,
  };
  const digest = sha256Hex(canonicalize(payload));
  return {
    ...payload,
    digest,
    receiptId: `qrel_${digest.slice(0, 24)}`,
  };
}

async function runBoundedScan({ scannerImpl, upload, maxScanRetries = 1, retryDelayMs = 10, sleep = defaultSleep }) {
  let attempts = 0;
  let lastError = null;

  while (attempts <= maxScanRetries) {
    attempts += 1;
    try {
      const output = await scannerImpl.scan({
        contentHash: upload.contentHash,
        byteHash: upload.byteHash,
        fileName: upload.fileName,
        mimeType: upload.mimeType,
        sizeBytes: upload.sizeBytes,
      });
      return { ok: true, output: output || { infected: false }, attempts };
    } catch (error) {
      lastError = error;
      if (attempts > maxScanRetries) break;
      if (retryDelayMs > 0) await sleep(retryDelayMs * attempts);
    }
  }

  return {
    ok: false,
    error: lastError instanceof Error ? lastError.message : String(lastError),
    attempts,
  };
}

function evaluateScanOutcome({ upload, scanOutcome, scannerName = "default" }) {
  if (!scanOutcome.ok) {
    return {
      state: QUARANTINE_COMPAT_STATES.SCANNER_UNAVAILABLE,
      workflowStatus: UPLOAD_WORKFLOW_STATUS.QUARANTINED_SCAN_FAILED,
      reason: "scanner_outage",
      scanResult: {
        verdict: "error",
        scanner: scannerName,
        message: scanOutcome.error,
      },
    };
  }

  const out = scanOutcome.output;
  const observedByteHash = out.byteHash ? String(out.byteHash).trim().toLowerCase() : null;
  const expectedByteHash = upload.byteHash ? String(upload.byteHash).trim().toLowerCase() : null;
  const hashMismatch = Boolean(expectedByteHash && observedByteHash && expectedByteHash !== observedByteHash);
  const sizeMismatch =
    Number.isFinite(upload.sizeBytes) &&
    Number.isFinite(out.sizeBytes) &&
    upload.sizeBytes !== out.sizeBytes;

  if (hashMismatch || sizeMismatch) {
    return {
      state: QUARANTINE_COMPAT_STATES.REJECTED,
      workflowStatus: UPLOAD_WORKFLOW_STATUS.QUARANTINED_REJECTED,
      reason: "content_hash_mismatch",
      scanResult: {
        verdict: "rejected",
        scanner: out.scannerName || scannerName,
        observedByteHash,
        expectedByteHash,
        observedSizeBytes: out.sizeBytes ?? null,
        expectedSizeBytes: upload.sizeBytes,
      },
    };
  }

  if (out.infected) {
    return {
      state: QUARANTINE_COMPAT_STATES.REJECTED,
      workflowStatus: UPLOAD_WORKFLOW_STATUS.QUARANTINED_REJECTED,
      reason: out.reason || "malware_signature",
      scanResult: {
        verdict: "infected",
        scanner: out.scannerName || scannerName,
        threats: Array.isArray(out.threats) ? out.threats : [],
        engineVersion: out.engineVersion || null,
        signatureVersion: out.signatureVersion || null,
      },
    };
  }

  if (out.requiresManualReview || out.indeterminate) {
    return {
      state: QUARANTINE_COMPAT_STATES.MANUAL_REVIEW,
      workflowStatus: UPLOAD_WORKFLOW_STATUS.QUARANTINED_MANUAL_REVIEW,
      reason: out.reason || (out.indeterminate ? "indeterminate_scan" : "manual_review_required"),
      scanResult: {
        verdict: out.indeterminate ? "indeterminate" : "review",
        scanner: out.scannerName || scannerName,
        notes: out.notes || null,
        engineVersion: out.engineVersion || null,
        signatureVersion: out.signatureVersion || null,
      },
    };
  }

  return {
    state: QUARANTINE_COMPAT_STATES.CLEAN,
    workflowStatus: UPLOAD_WORKFLOW_STATUS.RELEASED,
    reason: null,
    scanResult: {
      verdict: "clean",
      scanner: out.scannerName || scannerName,
      engineVersion: out.engineVersion || null,
      signatureVersion: out.signatureVersion || null,
    },
  };
}

/**
 * Submits a creator upload into quarantine and optionally runs an immediate
 * automated scan. Supports idempotent retries via `idempotencyKey`.
 */
export async function submitCreatorUploadToQuarantine({
  db,
  upload,
  actor,
  authorize,
  scannerImpl = null,
  idempotencyKey = null,
  quarantineTtlMs = 24 * 60 * 60 * 1000,
  maxScanRetries = 1,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "submitCreatorUploadToQuarantine requires a valid db handle.",
      details: { field: "db" },
    });
  }
  if (!upload || typeof upload !== "object") {
    throw new AppError("VALIDATION_MISSING_FIELD", {
      message: "upload metadata object is required.",
      details: { field: "upload" },
    });
  }

  const contentHash = String(upload.contentHash ?? "").trim();
  const fileName = String(upload.fileName ?? "").trim();
  const mimeType = String(upload.mimeType ?? "").trim();
  const sizeBytes = Number(upload.sizeBytes);
  const uploaderAddress = normalizeAddress(upload.uploaderAddress);
  const byteHash = upload.byteHash ? String(upload.byteHash).trim().toLowerCase() : null;

  if (!contentHash || !fileName || !mimeType || !uploaderAddress || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new AppError("VALIDATION_FIELD", {
      message: "Upload requires valid contentHash, fileName, mimeType, sizeBytes > 0, and uploaderAddress.",
      details: { contentHash: Boolean(contentHash), fileName: Boolean(fileName), mimeType: Boolean(mimeType), sizeBytes },
    });
  }

  const auth = authorizeUploadQuarantineAction({
    actor,
    action: "submit",
    uploaderAddress,
    authorize,
  });

  const col = db.collection(UPLOAD_QUARANTINE_COLLECTION);
  const existing = await col.findOne({ contentHash });

  if (existing) {
    const sameIdempotencyKey = Boolean(idempotencyKey && existing.submitIdempotencyKey === idempotencyKey);
    const sameUploadPayload =
      existing.uploaderAddress === uploaderAddress &&
      existing.byteHash === byteHash &&
      existing.sizeBytes === sizeBytes;

    if (sameIdempotencyKey && sameUploadPayload) {
      return { ok: true, idempotent: true, record: existing };
    }
    if (sameIdempotencyKey && !sameUploadPayload) {
      throw new AppError("CONFLICT_IDEMPOTENCY_KEY", {
        message: "Idempotency key was reused with different upload metadata.",
        details: { contentHash, idempotencyKey },
      });
    }
    throw new AppError("CONFLICT_DUPLICATE", {
      message: "A quarantine record already exists for this contentHash.",
      details: { contentHash },
    });
  }

  const runDate = now() instanceof Date ? now() : new Date(now());
  const timestamp = runDate.toISOString();

  let state = QUARANTINE_COMPAT_STATES.PENDING;
  let workflowStatus = UPLOAD_WORKFLOW_STATUS.QUARANTINED_PENDING_SCAN;
  let reason = null;
  let scanResult = null;
  let attemptCount = 0;
  let releaseReceipt = null;
  const history = [
    {
      action: "upload_quarantined",
      actor: auth.actorId,
      role: auth.role,
      workflowStatus,
      timestamp,
    },
  ];

  if (scannerImpl && typeof scannerImpl.scan === "function") {
    const scanOutcome = await runBoundedScan({
      scannerImpl,
      upload: { contentHash, byteHash, fileName, mimeType, sizeBytes },
      maxScanRetries,
      retryDelayMs,
      sleep,
    });
    attemptCount = scanOutcome.attempts;
    const verdict = evaluateScanOutcome({
      upload: { contentHash, byteHash, fileName, mimeType, sizeBytes },
      scanOutcome,
      scannerName: scannerImpl.name || "default",
    });

    state = verdict.state;
    workflowStatus = verdict.workflowStatus;
    reason = verdict.reason;
    scanResult = verdict.scanResult;

    if (workflowStatus === UPLOAD_WORKFLOW_STATUS.RELEASED) {
      releaseReceipt = buildReleaseReceipt({
        contentHash,
        byteHash,
        releasedBy: "automated-scanner",
        reason: "automated_clean_scan",
        releasedAt: timestamp,
      });
    }

    history.push({
      action: "automated_scan_completed",
      actor: scannerImpl.name || "default",
      workflowStatus,
      reason,
      attempts: attemptCount,
      timestamp,
    });
  }

  const record = {
    contentHash,
    byteHash,
    fileName,
    mimeType,
    sizeBytes,
    uploaderAddress,
    materialId: upload.materialId || null,
    state,
    workflowStatus,
    reason,
    scanner: scannerImpl?.name || null,
    scanResult,
    attemptCount,
    version: 1,
    submitIdempotencyKey: idempotencyKey || null,
    releaseIdempotencyKey: null,
    assignedOperator: null,
    releaseReceipt,
    internalNotes: [],
    workflowHistory: history,
    expiresAt: new Date(runDate.getTime() + quarantineTtlMs),
    createdAt: runDate,
    updatedAt: runDate,
  };

  await col.insertOne(record);

  if (typeof auditSink === "function") {
    await auditSink({
      action: "quarantine.upload_submitted",
      actor: auth.actorId,
      contentHash,
      workflowStatus,
      state,
      attemptCount,
      timestamp,
    });
  }

  return { ok: true, idempotent: false, record };
}

/**
 * Retries scanning for a quarantined upload stuck in `quarantined_scan_failed`
 * or `quarantined_pending_scan`. Escalates to `quarantined_manual_review` if
 * `maxTotalAttempts` is exceeded so retries never loop indefinitely.
 */
export async function retryQuarantinedUploadScan({
  db,
  contentHash,
  actor,
  authorize,
  scannerImpl,
  maxTotalAttempts = 3,
  maxScanRetries = 0,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", { message: "Valid db handle is required.", details: { field: "db" } });
  }
  if (!scannerImpl || typeof scannerImpl.scan !== "function") {
    throw new AppError("VALIDATION_MISSING_FIELD", {
      message: "scannerImpl with scan() method is required.",
      details: { field: "scannerImpl" },
    });
  }

  const col = db.collection(UPLOAD_QUARANTINE_COLLECTION);
  const record = await col.findOne({ contentHash });
  if (!record) {
    throw new AppError("NOT_FOUND", { message: "Quarantine record not found.", details: { contentHash } });
  }

  const auth = authorizeUploadQuarantineAction({ actor, action: "retry_scan", record, authorize });

  if (!RETRYABLE_WORKFLOW_STATUSES.has(record.workflowStatus)) {
    throw new AppError("CONFLICT_STATE", {
      message: "Upload is not in a retryable quarantine scan state.",
      details: { contentHash, workflowStatus: record.workflowStatus },
    });
  }

  const runDate = now() instanceof Date ? now() : new Date(now());
  const timestamp = runDate.toISOString();
  const currentVersion = record.version || 1;

  // Cap retries: escalate to operator manual review once maxTotalAttempts is reached
  if ((record.attemptCount || 0) >= maxTotalAttempts) {
    const escalated = await col.findOneAndUpdate(
      { contentHash, version: currentVersion },
      {
        $set: {
          state: QUARANTINE_COMPAT_STATES.MANUAL_REVIEW,
          workflowStatus: UPLOAD_WORKFLOW_STATUS.QUARANTINED_MANUAL_REVIEW,
          reason: "max_scan_retries_exceeded",
          version: currentVersion + 1,
          updatedAt: runDate,
        },
        $push: {
          workflowHistory: {
            action: "escalated_to_manual_review",
            actor: auth.actorId,
            reason: "max_scan_retries_exceeded",
            attemptCount: record.attemptCount,
            timestamp,
          },
        },
      },
      { returnDocument: "after" }
    );

    if (!escalated) {
      throw new AppError("CONFLICT_VERSION", { message: "Concurrent modification while escalating scan." });
    }

    return { ok: true, escalated: true, record: escalated };
  }

  const scanOutcome = await runBoundedScan({
    scannerImpl,
    upload: record,
    maxScanRetries,
    retryDelayMs,
    sleep,
  });

  const verdict = evaluateScanOutcome({
    upload: record,
    scanOutcome,
    scannerName: scannerImpl.name || "default",
  });

  const nextAttempts = (record.attemptCount || 0) + scanOutcome.attempts;
  const reachedCapAndFailed =
    verdict.workflowStatus === UPLOAD_WORKFLOW_STATUS.QUARANTINED_SCAN_FAILED &&
    nextAttempts >= maxTotalAttempts;

  const finalState = reachedCapAndFailed ? QUARANTINE_COMPAT_STATES.MANUAL_REVIEW : verdict.state;
  const finalStatus = reachedCapAndFailed
    ? UPLOAD_WORKFLOW_STATUS.QUARANTINED_MANUAL_REVIEW
    : verdict.workflowStatus;
  const finalReason = reachedCapAndFailed ? "max_scan_retries_exceeded" : verdict.reason;

  const releaseReceipt =
    finalStatus === UPLOAD_WORKFLOW_STATUS.RELEASED
      ? buildReleaseReceipt({
          contentHash,
          byteHash: record.byteHash,
          releasedBy: "automated-scanner",
          reason: "automated_clean_rescan",
          releasedAt: timestamp,
        })
      : record.releaseReceipt;

  const updated = await col.findOneAndUpdate(
    { contentHash, version: currentVersion },
    {
      $set: {
        state: finalState,
        workflowStatus: finalStatus,
        reason: finalReason,
        scanner: scannerImpl.name || record.scanner,
        scanResult: verdict.scanResult,
        attemptCount: nextAttempts,
        releaseReceipt,
        version: currentVersion + 1,
        updatedAt: runDate,
      },
      $push: {
        workflowHistory: {
          action: reachedCapAndFailed ? "scan_retry_escalated" : "scan_retried",
          actor: auth.actorId,
          workflowStatus: finalStatus,
          reason: finalReason,
          attempts: nextAttempts,
          timestamp,
        },
      },
    },
    { returnDocument: "after" }
  );

  if (!updated) {
    throw new AppError("CONFLICT_VERSION", { message: "Concurrent modification during quarantine scan retry." });
  }

  if (typeof auditSink === "function") {
    await auditSink({
      action: "quarantine.scan_retried",
      actor: auth.actorId,
      contentHash,
      workflowStatus: finalStatus,
      escalated: reachedCapAndFailed,
      attemptCount: nextAttempts,
      timestamp,
    });
  }

  return { ok: true, escalated: reachedCapAndFailed, record: updated };
}

/**
 * Operator claims a quarantined upload for manual inspection.
 */
export async function claimQuarantineReview({
  db,
  contentHash,
  operator,
  authorize,
  expectedVersion = null,
  note = null,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const col = db.collection(UPLOAD_QUARANTINE_COLLECTION);
  const record = await col.findOne({ contentHash });
  if (!record) {
    throw new AppError("NOT_FOUND", { message: "Quarantine record not found.", details: { contentHash } });
  }

  const auth = authorizeUploadQuarantineAction({ actor: operator, action: "claim_review", record, authorize });

  if (record.workflowStatus === UPLOAD_WORKFLOW_STATUS.RELEASED) {
    throw new AppError("CONFLICT_STATE", {
      message: "Cannot claim review for an already released upload.",
      details: { contentHash, workflowStatus: record.workflowStatus },
    });
  }

  const currentVersion = record.version || 1;
  if (expectedVersion !== null && expectedVersion !== currentVersion) {
    throw new AppError("CONFLICT_VERSION", {
      message: "Quarantine record version mismatch.",
      details: { expectedVersion, currentVersion },
    });
  }

  const runDate = now() instanceof Date ? now() : new Date(now());
  const timestamp = runDate.toISOString();

  const updateOp = {
    $set: {
      assignedOperator: auth.actorId,
      version: currentVersion + 1,
      updatedAt: runDate,
    },
    $push: {
      workflowHistory: {
        action: "review_claimed",
        actor: auth.actorId,
        timestamp,
      },
    },
  };
  if (note) {
    updateOp.$push.internalNotes = { actor: auth.actorId, note: String(note), timestamp };
  }

  const updated = await col.findOneAndUpdate(
    { contentHash, version: currentVersion },
    updateOp,
    { returnDocument: "after" }
  );

  if (!updated) {
    throw new AppError("CONFLICT_VERSION", { message: "Concurrent modification while claiming review." });
  }

  if (typeof auditSink === "function") {
    await auditSink({
      action: "quarantine.review_claimed",
      actor: auth.actorId,
      contentHash,
      timestamp,
    });
  }

  return { ok: true, record: updated };
}

/**
 * Operator releases a quarantined upload so it can be published/delivered.
 * Enforces operator RBAC, conflict-of-interest, optimistic concurrency,
 * idempotent retries, and dual-control for high-risk rejected overrides.
 */
export async function releaseQuarantinedUpload({
  db,
  contentHash,
  operator,
  authorize,
  reason,
  ticketId = null,
  internalNote = null,
  idempotencyKey = null,
  expectedVersion = null,
  allowRejectedOverride = false,
  secondApprover = null,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const col = db.collection(UPLOAD_QUARANTINE_COLLECTION);
  const record = await col.findOne({ contentHash });
  if (!record) {
    throw new AppError("NOT_FOUND", { message: "Quarantine record not found.", details: { contentHash } });
  }

  const auth = authorizeUploadQuarantineAction({ actor: operator, action: "release", record, authorize });

  if (!reason || typeof reason !== "string" || !reason.trim()) {
    throw new AppError("VALIDATION_MISSING_FIELD", {
      message: "Operator release requires an explicit justification reason.",
      details: { field: "reason" },
    });
  }

  // Idempotent retry if already released under the exact same idempotencyKey
  if (
    record.workflowStatus === UPLOAD_WORKFLOW_STATUS.RELEASED &&
    idempotencyKey &&
    record.releaseIdempotencyKey === idempotencyKey
  ) {
    return { ok: true, idempotent: true, receipt: record.releaseReceipt, record };
  }

  // High-risk rejected upload requires explicit override + distinct second operator approval
  let secondApproverId = null;
  if (record.workflowStatus === UPLOAD_WORKFLOW_STATUS.QUARANTINED_REJECTED) {
    if (!allowRejectedOverride || !secondApprover) {
      throw new AppError("CONFLICT_STATE", {
        message: "Releasing a rejected upload requires allowRejectedOverride and a distinct secondApprover.",
        details: { contentHash, workflowStatus: record.workflowStatus, reason: record.reason },
      });
    }
    const secondAuth = authorizeUploadQuarantineAction({
      actor: secondApprover,
      action: "release",
      record,
      authorize,
    });
    if (secondAuth.actorId === auth.actorId) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Dual-control violation: secondApprover must differ from releasing operator.",
        details: { reason: "dual_control_violation" },
      });
    }
    secondApproverId = secondAuth.actorId;
  } else if (!OPERATOR_RELEASABLE_STATUSES.has(record.workflowStatus)) {
    throw new AppError("CONFLICT_STATE", {
      message: "Upload is not in an operator-releasable quarantine state.",
      details: { contentHash, workflowStatus: record.workflowStatus },
    });
  }

  const currentVersion = record.version || 1;
  if (expectedVersion !== null && expectedVersion !== currentVersion) {
    throw new AppError("CONFLICT_VERSION", {
      message: "Quarantine record version mismatch during release.",
      details: { expectedVersion, currentVersion },
    });
  }

  const runDate = now() instanceof Date ? now() : new Date(now());
  const timestamp = runDate.toISOString();
  const cleanReason = reason.trim();

  const receipt = buildReleaseReceipt({
    contentHash,
    byteHash: record.byteHash,
    releasedBy: auth.actorId,
    secondApprover: secondApproverId,
    reason: cleanReason,
    ticketId,
    releasedAt: timestamp,
  });

  const updateOp = {
    $set: {
      state: QUARANTINE_COMPAT_STATES.CLEAN,
      workflowStatus: UPLOAD_WORKFLOW_STATUS.RELEASED,
      reason: null,
      releaseIdempotencyKey: idempotencyKey || null,
      releaseReceipt: receipt,
      version: currentVersion + 1,
      updatedAt: runDate,
    },
    $push: {
      workflowHistory: {
        action: "operator_released",
        actor: auth.actorId,
        secondApprover: secondApproverId,
        reason: cleanReason,
        ticketId,
        receiptId: receipt.receiptId,
        timestamp,
      },
    },
  };
  if (internalNote) {
    updateOp.$push.internalNotes = { actor: auth.actorId, note: String(internalNote), timestamp };
  }

  const updated = await col.findOneAndUpdate(
    { contentHash, version: currentVersion },
    updateOp,
    { returnDocument: "after" }
  );

  if (!updated) {
    throw new AppError("CONFLICT_VERSION", { message: "Concurrent modification while releasing quarantined upload." });
  }

  if (typeof auditSink === "function") {
    await auditSink({
      action: "quarantine.operator_released",
      actor: auth.actorId,
      secondApprover: secondApproverId,
      contentHash,
      receiptId: receipt.receiptId,
      reason: cleanReason,
      ticketId,
      timestamp,
    });
  }

  return { ok: true, idempotent: false, receipt, record: updated };
}

/**
 * Operator permanently rejects a quarantined upload (fails closed).
 */
export async function rejectQuarantinedUpload({
  db,
  contentHash,
  operator,
  authorize,
  reason,
  internalNote = null,
  expectedVersion = null,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const col = db.collection(UPLOAD_QUARANTINE_COLLECTION);
  const record = await col.findOne({ contentHash });
  if (!record) {
    throw new AppError("NOT_FOUND", { message: "Quarantine record not found.", details: { contentHash } });
  }

  const auth = authorizeUploadQuarantineAction({ actor: operator, action: "reject", record, authorize });

  if (!reason || typeof reason !== "string" || !reason.trim()) {
    throw new AppError("VALIDATION_MISSING_FIELD", {
      message: "Operator rejection requires a reason.",
      details: { field: "reason" },
    });
  }

  if (record.workflowStatus === UPLOAD_WORKFLOW_STATUS.RELEASED) {
    throw new AppError("CONFLICT_STATE", {
      message: "Use rollbackQuarantineRelease to revoke an already released upload.",
      details: { contentHash, workflowStatus: record.workflowStatus },
    });
  }

  const currentVersion = record.version || 1;
  if (expectedVersion !== null && expectedVersion !== currentVersion) {
    throw new AppError("CONFLICT_VERSION", {
      message: "Quarantine record version mismatch during rejection.",
      details: { expectedVersion, currentVersion },
    });
  }

  const runDate = now() instanceof Date ? now() : new Date(now());
  const timestamp = runDate.toISOString();
  const cleanReason = reason.trim();

  const updateOp = {
    $set: {
      state: QUARANTINE_COMPAT_STATES.REJECTED,
      workflowStatus: UPLOAD_WORKFLOW_STATUS.QUARANTINED_REJECTED,
      reason: cleanReason,
      version: currentVersion + 1,
      updatedAt: runDate,
    },
    $push: {
      workflowHistory: {
        action: "operator_rejected",
        actor: auth.actorId,
        reason: cleanReason,
        timestamp,
      },
    },
  };
  if (internalNote) {
    updateOp.$push.internalNotes = { actor: auth.actorId, note: String(internalNote), timestamp };
  }

  const updated = await col.findOneAndUpdate(
    { contentHash, version: currentVersion },
    updateOp,
    { returnDocument: "after" }
  );

  if (!updated) {
    throw new AppError("CONFLICT_VERSION", { message: "Concurrent modification while rejecting upload." });
  }

  if (typeof auditSink === "function") {
    await auditSink({
      action: "quarantine.operator_rejected",
      actor: auth.actorId,
      contentHash,
      reason: cleanReason,
      timestamp,
    });
  }

  return { ok: true, record: updated };
}

/**
 * Rolls back a prior release by immediately re-quarantining the upload.
 * Sets `state` to `manual_review` (or `rejected`) so publishing/delivery fails
 * closed immediately.
 */
export async function rollbackQuarantineRelease({
  db,
  contentHash,
  operator,
  authorize,
  reason,
  targetState = QUARANTINE_COMPAT_STATES.MANUAL_REVIEW,
  expectedVersion = null,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const col = db.collection(UPLOAD_QUARANTINE_COLLECTION);
  const record = await col.findOne({ contentHash });
  if (!record) {
    throw new AppError("NOT_FOUND", { message: "Quarantine record not found.", details: { contentHash } });
  }

  const auth = authorizeUploadQuarantineAction({
    actor: operator,
    action: "rollback_release",
    record,
    authorize,
  });

  if (!reason || typeof reason !== "string" || !reason.trim()) {
    throw new AppError("VALIDATION_MISSING_FIELD", {
      message: "Rollback of an upload release requires an explicit reason.",
      details: { field: "reason" },
    });
  }

  if (
    targetState !== QUARANTINE_COMPAT_STATES.MANUAL_REVIEW &&
    targetState !== QUARANTINE_COMPAT_STATES.REJECTED
  ) {
    throw new AppError("VALIDATION_FIELD", {
      message: "targetState for rollback must be 'manual_review' or 'rejected'.",
      details: { field: "targetState", targetState },
    });
  }

  if (record.workflowStatus !== UPLOAD_WORKFLOW_STATUS.RELEASED) {
    throw new AppError("CONFLICT_STATE", {
      message: "Only a released upload can be rolled back to quarantine.",
      details: { contentHash, workflowStatus: record.workflowStatus },
    });
  }

  const currentVersion = record.version || 1;
  if (expectedVersion !== null && expectedVersion !== currentVersion) {
    throw new AppError("CONFLICT_VERSION", {
      message: "Quarantine record version mismatch during rollback.",
      details: { expectedVersion, currentVersion },
    });
  }

  const runDate = now() instanceof Date ? now() : new Date(now());
  const timestamp = runDate.toISOString();
  const cleanReason = reason.trim();
  const revokedReceiptId = record.releaseReceipt?.receiptId ?? null;
  const nextWorkflowStatus =
    targetState === QUARANTINE_COMPAT_STATES.REJECTED
      ? UPLOAD_WORKFLOW_STATUS.QUARANTINED_REJECTED
      : UPLOAD_WORKFLOW_STATUS.RELEASE_REVOKED;

  const updated = await col.findOneAndUpdate(
    { contentHash, version: currentVersion },
    {
      $set: {
        state: targetState,
        workflowStatus: nextWorkflowStatus,
        reason: cleanReason,
        releaseReceipt: null,
        releaseIdempotencyKey: null,
        version: currentVersion + 1,
        updatedAt: runDate,
      },
      $push: {
        workflowHistory: {
          action: "release_rolled_back",
          actor: auth.actorId,
          reason: cleanReason,
          revokedReceiptId,
          targetState,
          timestamp,
        },
      },
    },
    { returnDocument: "after" }
  );

  if (!updated) {
    throw new AppError("CONFLICT_VERSION", { message: "Concurrent modification during release rollback." });
  }

  if (typeof auditSink === "function") {
    await auditSink({
      action: "quarantine.release_rolled_back",
      actor: auth.actorId,
      contentHash,
      revokedReceiptId,
      targetState,
      reason: cleanReason,
      timestamp,
    });
  }

  return { ok: true, revokedReceiptId, record: updated };
}

/**
 * Returns a role-scoped view of a quarantined upload.
 * Creators receive safe status fields only (no internal operator notes or
 * internal scanner error internals); operators receive the full forensic record.
 */
export async function getUploadQuarantineStatus({ db, contentHash, actor, authorize } = {}) {
  const col = db.collection(UPLOAD_QUARANTINE_COLLECTION);
  const record = await col.findOne({ contentHash });
  if (!record) {
    throw new AppError("NOT_FOUND", { message: "Quarantine record not found.", details: { contentHash } });
  }

  const auth = authorizeUploadQuarantineAction({ actor, action: "read", record, authorize });

  if (auth.isOperator) {
    return {
      scope: "operator",
      record,
      publishAllowed:
        record.state === QUARANTINE_COMPAT_STATES.CLEAN &&
        record.workflowStatus === UPLOAD_WORKFLOW_STATUS.RELEASED,
    };
  }

  // Creator-safe projection: omits internalNotes, assignedOperator, raw scanner internals
  return {
    scope: "creator",
    record: {
      contentHash: record.contentHash,
      fileName: record.fileName,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      state: record.state,
      workflowStatus: record.workflowStatus,
      reason: record.reason,
      attemptCount: record.attemptCount,
      version: record.version,
      releaseReceiptId: record.releaseReceipt?.receiptId ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    },
    publishAllowed:
      record.state === QUARANTINE_COMPAT_STATES.CLEAN &&
      record.workflowStatus === UPLOAD_WORKFLOW_STATUS.RELEASED,
  };
}

/**
 * Fail-closed publish/delivery gate compatible with `quarantine` collection.
 */
export async function checkUploadPublishGate(db, contentHash) {
  const col = db.collection(UPLOAD_QUARANTINE_COLLECTION);
  const record = await col.findOne({ contentHash });
  if (!record) {
    return { allowed: false, state: QUARANTINE_COMPAT_STATES.PENDING, reason: "no_quarantine_record" };
  }
  const allowed =
    record.state === QUARANTINE_COMPAT_STATES.CLEAN &&
    (!record.workflowStatus || record.workflowStatus === UPLOAD_WORKFLOW_STATUS.RELEASED);
  return {
    allowed,
    state: record.state,
    workflowStatus: record.workflowStatus ?? null,
    reason: allowed ? null : record.reason || record.workflowStatus || record.state,
  };
}
