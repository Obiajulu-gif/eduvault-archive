# Entitlement Cache Rebuild Verification After Disaster Recovery

> Issue #1198 — Safe, verified disaster-recovery (DR) entitlement cache rebuilds with security-leak blocking, binding checks, retries, and snapshot rollback.

## Overview

`entitlement_cache` is a derived, recoverable view of authoritative `purchases`, `refunds`, and `materials`. After a disaster recovery restore or chain/region failover, simply repopulating from `purchases` is insufficient:

- Refunded, disputed, or expired purchases can accidentally be resurrected as `active: true`.
- Pre-DR snapshots may carry stale `cacheVersion`, outdated `sourceVersion`, or pre-failover `network`, `contractId`, and `contentHash` bindings.
- A write failure partway through a `deleteMany` + `insertMany` rebuild can leave `entitlement_cache` truncated.

`src/lib/ops/entitlementCacheDrVerifier.js` addresses these gaps with three composable operations:

1. `verifyEntitlementCacheAfterDr` — read-only post-DR verification that computes deterministic `expectedDigest` vs `actualDigest`, categorizes every discrepancy, and returns `drReadinessStatus` (`READY` | `DRIFT_DETECTED` | `BLOCKED_SECURITY_LEAK`).
2. `executeDrEntitlementCacheRebuild` — dry-run-first (`dryRun = true` default) DR rebuild that captures a pre-rebuild `rollbackSnapshot`, rebuilds `entitlement_cache` (persisting revoked entries explicitly as `active: false, state: "revoked"`), and runs a mandatory post-rebuild verification gate.
3. `rollbackDrEntitlementCacheRebuild` — restores `entitlement_cache` to `rollbackSnapshot` either automatically on failure (`rollbackOnFailure = true`) or manually by an operator.

## Violation Taxonomy

| Violation Code | Severity | Meaning |
|---|---|---|
| `revoked_still_active` | **Security Leak** (`BLOCKED_SECURITY_LEAK`) | A refunded, disputed, or expired purchase is cached as `active: true` |
| `extra_active_entitlement` | **Security Leak** (`BLOCKED_SECURITY_LEAK`) | An active cache entry exists with no qualifying completed purchase |
| `missing_entitlement` | Drift (`DRIFT_DETECTED`) | A valid, unrevoked purchase is absent from `entitlement_cache` |
| `state_mismatch` | Drift (`DRIFT_DETECTED`) | A valid, unrevoked purchase is cached as inactive/revoked |
| `stale_cache_version` | Drift (`DRIFT_DETECTED`) | Entry `cacheVersion < expectedCacheVersion` |
| `binding_mismatch` | Drift (`DRIFT_DETECTED`) | Entry `network`, `contractId`, or `contentHash` disagrees with DR target |
| `stale_source_version` | Drift (`DRIFT_DETECTED`) | Entry `sourceVersion` (or `updatedAt`) lags the authoritative purchase |

## Authorization Model

- `verify`: allowed for `admin`, `operator`, `auditor`, `system` (or custom `authorize`).
- `rebuild` and `rollback`: restricted to `admin`, `operator`, `system`. Read-only `auditor`, `learner`, and `creator` roles fail closed with `AUTH_FORBIDDEN` (403); missing actors fail with `AUTH_UNAUTHENTICATED` (401) before touching the database.

## Edge Cases & Failure Handling

- **Refunded/Disputed/Expired purchases during DR**: Both `purchases.settlementState` (`Refunded`, `Disputed`, `Expired`) and settled documents in `refunds` mark the derived expectation as `active: false, state: "revoked"`, preventing access resurrection during rebuild.
- **Transient DB errors**: Collection reads, `deleteMany`, and batched `insertMany` retry with bounded backoff (`maxRetries`, `retryDelayMs`). Non-retryable `AppError`s fail immediately without retrying.
- **Mid-rebuild write failure**: When `rollbackOnFailure` is `true` (default), `executeDrEntitlementCacheRebuild` automatically invokes `rollbackDrEntitlementCacheRebuild` to restore the pre-rebuild snapshot instead of leaving an empty or partial cache.
- **Post-rebuild verification failure**: If concurrent writes or corruption cause post-rebuild verification to fail, automatic rollback triggers and the report returns `ok: false`.
- **Idempotency**: Re-running `executeDrEntitlementCacheRebuild({ dryRun: false })` converges to the same canonical `expectedDigest === actualDigest` with `violationCount === 0`.

## Recovery & Rollback Runbook

1. Run read-only verification first: `verifyEntitlementCacheAfterDr({ db, actor, expectedNetwork, expectedContractId, expectedCacheVersion })`.
2. Preview the rebuild with `executeDrEntitlementCacheRebuild({ ..., dryRun: true })` and inspect `before` and `plannedWrites`.
3. Execute with `dryRun: false` and persist the returned `rollbackSnapshot` in the DR incident record.
4. Confirm `report.ok === true` and `report.drReadinessStatus === "READY"` before shifting traffic.
5. If downstream canary checks regress, revert immediately with `rollbackDrEntitlementCacheRebuild({ db, rollbackSnapshot, actor, reason })`.

## Contract Compatibility & Migration Plan

- Purely additive module; preserves all `entitlement_cache` fields consumed by `src/lib/entitlement.js` (`buyerAddress`, `materialId`, `active`, `state`, `source`, `purchaseId`, `settlementState`, `network`, `contractId`, `contentHash`, `cacheVersion`, `checkedAt`, `updatedAt`, `createdAt`) and `scripts/rebuild-entitlement-cache.mjs` (`sourceVersion`, `rebuiltAt`).
- No database migration is required.
