# Deterministic Restore Verification for Learner Entitlement History

> Issue #1197 — Complements point-in-time snapshot checks in `src/lib/ops/restoreVerification.js` and `scripts/restore-verification.mjs`.

## Overview

A point-in-time restore check can confirm that active `entitlement_cache` entries match current `purchases`, yet still miss subtle historical corruption: truncated refund trails, out-of-order grant/revocation timestamps, sequence gaps in `entitlement_history`, or an active cache entry surviving a settled refund.

`src/lib/ops/entitlementHistoryRestoreVerifier.js` adds a deterministic verification layer that:

1. Normalizes entitlement lifecycle events from `purchases`, `refunds`, and `entitlement_history` into canonical records via `src/lib/canonical.js`.
2. Sorts and deduplicates events canonically so MongoDB cursor order, duplicate replay deliveries, or wallet casing differences never perturb the output.
3. Computes byte-stable per-learner digests (`learnerDigests`) and an aggregate SHA-256 `historyDigest` + `verificationId` (`ehrv_<24hex>`).
4. Enforces chronological, sequence, cache-consistency, and optional pre-backup baseline digest invariants.
5. Persists idempotent verification checkpoints (`restore_verification_checkpoints`) and supports operator rollback prior to cutover.

## Verification Invariants

| Violation Code | Trigger | Promotion Gate |
|---|---|---|
| `malformed_history_record` | Missing `buyerAddress`, `materialId`, invalid timestamp, unknown event type, or negative/non-integer `sequence` | Blocks promotion |
| `orphan_revocation` | Revocation/refund event exists with no grant/purchase for the `(buyerAddress, materialId)` pair | Blocks promotion |
| `timeline_out_of_order` | Earliest revocation/expiry timestamp precedes earliest grant timestamp | Blocks promotion |
| `history_sequence_gap` | Non-contiguous explicit sequence numbers (expected `0..n-1`) | Blocks promotion |
| `duplicate_conflicting_sequence` | Two distinct events share the same sequence number for a learner/material pair | Blocks promotion |
| `active_after_terminal_revocation` | `entitlement_cache` still marks access active despite a settled refund/revocation with no subsequent `restored` event | Blocks promotion |
| `missing_active_entitlement` | Learner has an unrevoked grant in history but is missing or inactive in `entitlement_cache` | Blocks promotion |
| `history_baseline_digest_mismatch` | Restored `historyDigest` differs from pre-backup `baselineDigest` | Blocks promotion |
| `learner_digest_mismatch` / `missing_learner_history` | Restored per-learner digest differs from or omits a learner in `expectedLearnerDigests` | Blocks promotion |

## Authorization Model

All operations fail closed before reading or mutating any collection:

- **Verification (`verify`)**: Allowed for `admin`, `operator`, `auditor`, `system` (or a custom `authorize` callback). Unauthenticated calls return `AUTH_UNAUTHENTICATED` (401); learners/creators return `AUTH_FORBIDDEN` (403).
- **Checkpoint Rollback (`rollback`)**: Restricted to `admin` and `operator` (read-only `auditor` actors are denied with 403).

## Retry Semantics

- **Transient read/write retries**: Database reads and checkpoint inserts use bounded retries (`maxRetries`, `retryDelayMs`, injectable `sleep`). Non-retryable `AppError`s (401/403/400) are never retried.
- **Idempotent checkpoint replay**: Passing `persistCheckpoint: true` with an `idempotencyKey` returns the previously persisted non-rolled-back checkpoint (`idempotentReplay: true`) on retry without re-scanning collections or creating duplicate checkpoints.

## Edge Cases

- **Duplicate replay events**: Identical events arriving across retries or multiple sources are deduplicated via canonical serialization before hashing and sequence checks.
- **Legacy deployments without `entitlement_history`**: When the `entitlement_history` collection is empty or absent, the verifier synthesizes canonical history from `purchases` (including `settlementState`) and settled `refunds` without requiring a schema migration.
- **Restored access after prior revocation**: An explicit `restored` event chronologically after a revocation transitions the pair back to expected-active.
- **Case-insensitive wallets**: Mixed-case Stellar/EVM addresses normalize consistently to trimmed lowercase before grouping and hashing.

## Recovery & Rollback Behavior

1. **Derived cache drift only (`active_after_terminal_revocation` or `missing_active_entitlement`)**:
   - Follow `repairPlan` entry `rebuild_entitlement_cache` (`node scripts/rebuild-entitlement-cache.mjs --rebuild` or DR cache rebuild), then re-run `verifyLearnerEntitlementHistoryRestore`.
2. **History corruption or baseline digest mismatch**:
   - **Never auto-mutate immutable history.** Halt cutover, quarantine the target database, inspect offending records, and re-restore from an earlier verified snapshot or replay verified on-chain events.
3. **Aborted cutover after verification passed**:
   - Call `rollbackEntitlementHistoryVerificationCheckpoint({ db, checkpointId, actor, reason })`. This marks the checkpoint as rolled back (`rolledBackAt`, `rolledBackBy`, `rollbackReason`), is idempotent on repeat calls, and emits an audit event so automation will not treat the invalidated checkpoint as promotion approval.

## Contract Compatibility & Migration Plan

- Purely additive module (`src/lib/ops/entitlementHistoryRestoreVerifier.js`); all existing exports in `src/lib/ops/restoreVerification.js` and CLI flags in `scripts/verify-restore.mjs` remain unchanged.
- Reads existing collections (`purchases`, `refunds`, `entitlement_cache`) and optionally `entitlement_history` / `restore_verification_checkpoints` with no mandatory migration.
