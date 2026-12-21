# Creator Upload Quarantine and Operator Release Workflow

> Issue #1199 — End-to-end quarantine submission, scan retry/escalation, operator release with conflict-of-interest & dual-control controls, and immediate release rollback.

## Overview

`src/lib/publishing/quarantine.js` established the low-level automated malware scanner state machine (`pending -> clean | rejected | manual_review | timeout | scanner_unavailable`), while leaving operator review, release, rejection, and post-release revocation unhandled.

`src/lib/publishing/uploadQuarantineWorkflow.js` implements the full creator upload quarantine and operator release vertical slice on top of the same `quarantine` collection:

```mermaid
stateDiagram-v2
    [*] --> quarantined_pending_scan : submitCreatorUploadToQuarantine
    quarantined_pending_scan --> released : Automated clean scan
    quarantined_pending_scan --> quarantined_manual_review : Manual review / indeterminate
    quarantined_pending_scan --> quarantined_rejected : Malware / hash mismatch
    quarantined_pending_scan --> quarantined_scan_failed : Scanner outage (retries exhausted)
    quarantined_scan_failed --> quarantined_manual_review : maxTotalAttempts reached
    quarantined_scan_failed --> released : Retry scan clean OR Operator release
    quarantined_manual_review --> released : Operator release (receipt issued)
    quarantined_manual_review --> quarantined_rejected : Operator reject
    quarantined_rejected --> released : Dual-control override (2 distinct operators)
    released --> release_revoked : rollbackQuarantineRelease (manual_review)
    released --> quarantined_rejected : rollbackQuarantineRelease (rejected)
    release_revoked --> released : Re-release after re-verification
```

## Authorization & Governance Controls

| Action | Allowed Roles | Additional Guards |
|---|---|---|
| `submit` | `creator`, `operator`, `admin` | Creators may only submit for their own `uploaderAddress` |
| `read` / `retry_scan` | Uploading `creator`, `operator`, `admin` | Creator view redacts `internalNotes` and `assignedOperator` |
| `claim_review` / `release` / `reject` | `operator`, `admin` | **Conflict-of-interest guard**: actor cannot equal `uploaderAddress` |
| Override `quarantined_rejected` | `operator` + distinct `secondApprover` | **Dual-control guard**: requires `allowRejectedOverride: true` and 2 distinct operators, neither equal to `uploaderAddress` |
| `rollback_release` | `operator`, `admin` | Mandatory justification `reason`; immediately fails closed |

Unauthenticated callers fail with `AUTH_UNAUTHENTICATED` (401); unauthorized roles or conflict-of-interest violations fail with `AUTH_FORBIDDEN` (403).

## Retry & Concurrency Semantics

- **Submit idempotency**: Re-submitting the same `contentHash` + `idempotencyKey` with identical `uploaderAddress`, `byteHash`, and `sizeBytes` returns `{ ok: true, idempotent: true, record }`. Reusing the key with different payload throws `CONFLICT_IDEMPOTENCY_KEY` (409).
- **Release idempotency**: Retrying `releaseQuarantinedUpload` with the same `idempotencyKey` on an already released item returns the original deterministic `releaseReceipt` (`qrel_<24hex>`) without bumping `version`.
- **Bounded scan retries**: `submitCreatorUploadToQuarantine` retries transient scanner errors up to `maxScanRetries`. `retryQuarantinedUploadScan` enforces `maxTotalAttempts` (default `3`), automatically escalating repeated failures to `quarantined_manual_review` instead of looping infinitely.
- **Optimistic concurrency**: Disposition operations (`claim_review`, `release`, `reject`, `rollback_release`) support `expectedVersion` and atomically predicate updates on `{ contentHash, version }`, rejecting concurrent races with `CONFLICT_VERSION` (409).

## Edge Cases & Recovery / Rollback Behavior

- **Hash or byte-size tampering between upload and scan**: If the scanner observes a `byteHash` or `sizeBytes` mismatch against the submitted metadata, the upload immediately transitions to `quarantined_rejected` (`content_hash_mismatch`).
- **False-positive malware quarantine**: Two distinct operators (neither the uploader) can release a rejected upload via `allowRejectedOverride: true` and `secondApprover`, producing a dual-signed `releaseReceipt` recorded in `workflowHistory`.
- **Erroneous release or new post-release threat signature**: Call `rollbackQuarantineRelease({ db, contentHash, operator, reason, targetState })`. This clears `releaseReceipt`, sets `state` back to `manual_review` (or `rejected`), records `revokedReceiptId` in `workflowHistory`, and makes `checkUploadPublishGate` return `{ allowed: false }` immediately.

## Contract Compatibility & Migration Plan

- Writes backward-compatible `state` values (`pending`, `clean`, `rejected`, `manual_review`, `scanner_unavailable`) to the existing `quarantine` collection so `verifyMaterialNotQuarantined` and `replayQuarantine` continue operating unchanged.
- Adds additive workflow fields (`workflowStatus`, `version`, `assignedOperator`, `releaseReceipt`, `internalNotes`, `workflowHistory`, `submitIdempotencyKey`, `releaseIdempotencyKey`) with safe defaults when reading legacy records.
