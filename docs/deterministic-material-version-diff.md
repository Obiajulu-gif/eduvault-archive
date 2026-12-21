# Deterministic Material Version Diff for Learner Access

> Issue #1200 — Entitlement-gated, redacted, byte-stable material version diffs reconstructed from `materials` and `material_history`.

## Overview

When creators revise published learning materials (updating chapters, syllabus, pricing, or usage rights), learners with access need a trustworthy summary of what changed between two versions (`fromVersion` → `toVersion`). Previously, `/api/materials/history` exposed raw `material_history` rows without entitlement enforcement, field redaction, snapshot reconstruction, or deterministic digests.

`src/lib/materials/learnerVersionDiff.js` delivers a focused, contract-preserving vertical slice that:

1. Enforces fail-closed learner authorization (`authorizeLearnerVersionDiff`) across free-public materials, active entitlements, creator owners, and operators/admins.
2. Reconstructs contiguous snapshots `[1 .. currentVersion]` deterministically by walking `material_history` deltas backward from the current `materials` document.
3. Projects snapshots through a strict learner-safe allowlist (`LEARNER_VISIBLE_DIFF_FIELDS`), redacting sensitive fields (`storageKey`, `ipfsCid`, `moderationNotes`, `payoutAddress`, etc.).
4. Normalizes values via `src/lib/canonical.js` (`normalizePayload` with `sortArrays: true`) and computes lexicographically ordered field changes, impact classification, and a SHA-256 `diffDigest` / `diffId` (`mvd_<24hex>`).

## Authorization & Redaction Boundary

| Caller | Access Rule | Field Scope |
|---|---|---|
| Unauthenticated | Denied (`401 AUTH_UNAUTHENTICATED`) | None |
| Unentitled learner (paid/private) | Denied (`403 ENTITLEMENT_NOT_FOUND`) | None |
| Refunded / revoked / suspended learner | Denied (`403 ENTITLEMENT_REVOKED`) | None |
| Learner on quarantined/suspended material | Denied (`403 STORAGE_QUARANTINED`) | None |
| Entitled learner or free-public learner | Allowed (`audienceScope: "learner"`) | `LEARNER_VISIBLE_DIFF_FIELDS` only (`includeInternalMetadata: true` rejected with `403`) |
| Creator owner / `operator` / `admin` | Allowed | Learner-safe by default; may opt into `includeInternalMetadata: true` |

When an entitlement check fails with `state: "unavailable"` (503), the module retries transiently (if configured) and otherwise **fails closed** with `503 SERVICE_UNAVAILABLE`.

## Determinism & Impact Classification

- **Canonical normalization**: Unicode NFC, trimmed/collapsed whitespace, normalized numbers, sorted object keys, and sorted primitive arrays (`tags`) ensure formatting/cursor differences never create spurious diffs.
- **Stable ordering**: `changes` are sorted lexicographically by `field`, each carrying a per-field SHA-256 `fieldDigest`.
- **Impact levels** (ordered by severity): `none` < `metadata_update` < `pricing_change` < `visibility_change` < `licensing_change` < `content_update`.

## Edge Cases & Recovery / Rollback Behavior

- **Creator rollback to an earlier version**: If a creator edits a material in `v2` and reverts back to `v1`'s exact values in `v3`, diffing `v1 -> v3` returns `isNoop: true`, `revertedToEquivalentState: true`, `changes: []`, and `highestImpact: "none"`, while still surfacing `changeReasons` for transparency.
- **Reverse diffs for rollback preview**: Passing `allowReverse: true` allows computing `v2 -> v1` diffs safely (rejected with `400 VALIDATION_FIELD` by default).
- **History chain gap (`history_chain_gap`)**: If a `material_history` revision between `currentVersion` and `1` is missing, reconstruction refuses to guess and fails loudly with `409 CONFLICT_STATE` (`details.missingVersion` + `details.recoveryHint`). Recovery: restore the missing `material_history` row from backup or reconstruct an explicit snapshot before retrying.
- **Conflicting duplicate history rows (`conflicting_history_version`)**: Exact duplicate rows (e.g., from retry replays) are deduplicated cleanly; conflicting deltas for the same version fail loudly with `409 CONFLICT_STATE`.
- **Legacy unversioned v1 materials**: Materials missing `version` default safely to `version = 1` (matching `src/lib/backend/versionedWrite.js`).

## Contract Compatibility & Migration Plan

- Purely additive module (`src/lib/materials/learnerVersionDiff.js`).
- Reads existing `materials`, `material_history` (`buildMaterialHistoryEntry` format), `purchases`, `refunds`, `entitlement_cache`, and `users` collections with zero schema changes or breaking API changes to `/api/materials/history`.
