# Stale-Index Detection and Repair Workflow (#1279)

`src/lib/maintenance/staleIndexWorkflow.js` implements a dry-run-first workflow
for detecting and repairing index drift against authoritative source records
with bounded batch sizes, retry handling, authorization enforcement, and
snapshot-based rollback.

Implementation: `src/lib/maintenance/staleIndexWorkflow.js`
Tests: `src/lib/maintenance/staleIndexWorkflow.test.js`

## Detected Drift Categories

| Reason | Repair Action | Trigger |
| --- | --- | --- |
| `orphaned_entry` | `remove_orphan` | Index entry exists without a source record |
| `visibility_drift` | `remove_restricted` | Source is deleted, archived, private, suspended, or tombstoned |
| `missing_entry` | `insert_missing` | Indexable source record is absent from index |
| `version_lag` | `reindex` | `indexEntry.version < source.version` |
| `checksum_mismatch` | `reindex` | Stored checksum differs from canonical source checksum |
| `ttl_expired` | `reindex` | `now - indexedAt > maxStaleAgeMs` |

## Authorization Matrix

- **Detect / Dry-Run**: `admin`, `auditor`, `deployer`, `maintainer`, `operator`,
  `system`, CLI runs (`isCli: true`), or permissions `index:read`,
  `system:repair`, `catalog:manage`, `*`.
- **Apply Repair / Rollback**: `admin`, `deployer`, `maintainer`, `system`, CLI
  runs, or permissions `system:repair`, `catalog:manage`, `*`.

## Edge Cases, Recovery, and Rollback

1. **Dry-run by default**: `runStaleIndexRepairWorkflow` defaults to
   `dryRun: true` so operators inspect planned repairs before applying changes.
2. **Bounded work**: `maxItems` (default `500`, ceiling `5000`) bounds each
   invocation and returns `truncated: true` when additional stale entries remain.
3. **Transient failures**: Errors with `retryable: true` are retried up to
   `maxRetries` times; permanent errors are recorded in `failed`.
4. **Snapshot rollback**: Before mutating any index entry, the workflow records
   its pre-repair snapshot (`previousEntry` or `null`). When
   `rollbackOnFailure: true` and a permanent repair error occurs, all prior
   mutations in the run are reverted in reverse order via `restoreSnapshot`.
   Operators can also trigger manual rollback using `rollbackStaleIndexRepair`.
5. **Missing timestamps or checksums**: Entries lacking `indexedAt` do not false-
   positive on TTL checks; entries lacking `checksum` fall back to version and
   TTL checks so legacy index schemas remain compatible.

## Compatibility & Migration Plan

- Preserves the existing MongoDB search projection repair module
  (`src/lib/backend/searchIndexRepair.js` and `scripts/repair-search-index.mjs`)
  unchanged.
- New index types (catalog search, creator directory, entitlement cache) can
  adopt `runStaleIndexRepairWorkflow` by supplying collection-specific
  `applyRepair` and `restoreSnapshot` adapters without schema breaking changes.
