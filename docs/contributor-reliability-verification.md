# Contributor Reliability Verification

Issues #1290, #1295, #1300, and #1304 cover reliability work that is already
implemented in separate modules. This guide gives contributors one focused
command to run the regression tests for the four related areas:

```bash
npm run test:contributor-reliability
```

The command runs the existing Node test suites with the same `tsx` runner as
`npm run test:backend`. It does not connect to a deployed service. Fixture
database tests use an isolated test database, while resource-budget checks use
local deterministic workloads.

## Coverage map

| Area | Implementation and tests | Behaviors exercised |
| :--- | :--- | :--- |
| Rare failure fixtures (#1300) | [`failure-fixtures.mjs`](../scripts/lib/failure-fixtures.mjs), [`failure-fixtures.test.mjs`](../tests/backend/failure-fixtures.test.mjs) | Fixed-time fixture generation; schema-valid normal records; exact failure detection; automated, scripted, and manual repair outcomes; loader refusal in production. |
| Worst-case resource budgets (#1290) | [`resource-budgets.test.mjs`](../tests/backend/resource-budgets.test.mjs), [`resource-budgets.md`](resource-budgets.md) | Large catalog search, ledger hashing and verification, high-cardinality entitlements, and canonicalization under time and memory ceilings. |
| Field-level export authorization (#1304) | [`field-authorization.js`](../src/lib/learner-export/fieldAuthorization.js), [`field-authorization.test.mjs`](../tests/backend/field-authorization.test.mjs) | Role-specific field policies, cross-subject denial before export, secret redaction, transient fetch retries, no retry for authorization denial, and integrity verification. |
| Derived projection reconciliation (#1295) | [`projectionReconciler.js`](../src/lib/reconciliation/projectionReconciler.js), [`projection-reconciler.test.mjs`](../tests/backend/projection-reconciler.test.mjs) | Missing, orphaned, stale, and divergent projections; dry-run reports; authorization denial; retry and per-item failure isolation; idempotent repair and rollback. |

## Safe operation and recovery

- Fixture loading is for local/test data only. The loader refuses staging and
  production. Run `node scripts/load-failure-fixtures.mjs --unload` to remove
  only rows with fixture IDs after a local reproduction.
- Resource-budget checks are verification workloads. They do not mutate the
  database. If a ceiling fails, inspect the relevant workload and resource
  report before changing a limit; do not weaken a ceiling to make a test pass.
- Export authorization fails closed. A role or subject denial must not retry
  the fetch. Transient fetch failures may retry; exhausted retries are surfaced
  as `PermissionExportError`.
- Projection reconciliation is dry-run by default. Review its report before
  using `--execute`. Repairs retain a rollback snapshot; use
  `rollbackProjectionRepairs(db, report.rollbackSnapshot)` if post-repair
  validation fails. The source-of-truth collections are not rewritten by the
  repair path.

These are test and operational-guide changes only. They do not change database
schemas, export response contracts, resource ceilings, or reconciliation
behavior, so no data migration is needed.
