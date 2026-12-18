# Schema migration compatibility matrix (#1119)

The matrix records which schema versions each versioned collection supports,
which migration step moves between adjacent versions, and whether each step can
be reversed. It is data-only: no database access, no runtime behaviour change.

- Matrix and checks: [`src/lib/migrations/compatibility/matrix.js`](../src/lib/migrations/compatibility/matrix.js)
- Fixtures: [`src/lib/migrations/compatibility/fixtures/`](../src/lib/migrations/compatibility/fixtures/)
- Tests: [`tests/backend/schemaMigrationCompatibilityMatrix.test.mjs`](../tests/backend/schemaMigrationCompatibilityMatrix.test.mjs)

The read and write transforms themselves are described in
[SCHEMA_COMPATIBILITY.md](SCHEMA_COMPATIBILITY.md) and the catalog migration in
[CATALOG_SCHEMA_MIGRATIONS.md](CATALOG_SCHEMA_MIGRATIONS.md).

## Coverage

| Collection | Versions | Steps | Fixtures |
| --- | --- | --- | --- |
| `materials` | 1, 2 | v1 -> v2 (reversible) | `fixtures/materials/v1.json`, `fixtures/materials/v2.json` |
| `users` (creator profiles, #1234) | 1, 2 | v1 -> v2 (reversible) | `fixtures/users/v1.json`, `fixtures/users/v2.json` |

The matrix `min` and `latest` must match the live registry in `schemaCompat.js`.
The test suite fails if they drift.

## Checks

`checkCompatibilityCoverage()` returns a list of problems, empty when healthy:

- every version from `min` to `latest` has an entry and a fixture file;
- each fixture declares the version it is filed under (or no `schemaVersion`);
- each fixture contains every field its version requires;
- every adjacent pair has a migration step;
- every step is either reversible or states an `irreversibleReason`.

## Edge cases and behaviour

- **Unknown target version** (`targetVersion` above `latest` or below `min`):
  `readRecord` and `writeRecord` throw `UnsupportedSchemaVersionError`.
- **Document from an unknown newer version** (`schemaVersion` above `latest`):
  rejected rather than partially interpreted.
- **Legacy document with no `schemaVersion`**: treated as `min`.
- **Retry**: reads and writes are pure. Repeating the same call returns the same
  result and does not mutate the input, so a retried request is safe.
- **Downgrade**: a v2 record pinned to v1 goes through the catalog `down`
  transform. Any new step must be reversible or state why it is not.

## Recovery and rollback

- Each step is reversible unless the matrix says otherwise. Rollback uses the
  step's `down` transform, as described in
  [CATALOG_SCHEMA_MIGRATIONS.md](CATALOG_SCHEMA_MIGRATIONS.md).
- A new version must add a row to the matrix, a fixture for that version, and a
  step from the previous version before it ships. The coverage check blocks a
  partial change.
- If a step is ever irreversible, set `reversible: false` and a non-empty
  `irreversibleReason`. The coverage check rejects an irreversible step without a
  reason.
- Authorization does not apply to this layer. Access control stays with the
  API routes that call these transforms.

## Creator profile fixtures (#1234)

The dual-wallet profile migration (#747) used to exist only as a batch job
(`runProfileMigration`). Nothing showed that a legacy profile could be read in
the new shape, that rollback restored it, or that a profile written by a newer
deploy would be refused. The transform now lives in
[`src/lib/migrations/profileSchemaVersions.js`](../src/lib/migrations/profileSchemaVersions.js)
and is shared by:

- the batch migration and its rollback (`runProfileMigration`, which `$set`s
  `buildProfileV2Fields(doc)` and `$unset`s `PROFILE_V2_FIELDS`);
- the session read path (`normalizeProfileForSession` uses the same
  `deriveProfileWallets`);
- the record schema registry (`registerRecordSchema("users", …)` in
  `schemaCompat.js`), and through it the registry-driven harness and
  `npm run schema:compat`.

Stored-shape fixtures are in
[`src/lib/migrations/__fixtures__/schema-compat/users/`](../src/lib/migrations/__fixtures__/schema-compat/users/README.md):
an unversioned EVM profile, an explicit v1 Stellar profile, a migrated v2
profile, a native dual-wallet v2 profile, a v3 profile from a "future" deploy,
and a golden file for the v1 → v2 output.

`tests/backend/profile-schema-compat-fixtures.test.mjs` checks:

- **normal**: the harness passes for `users` with no warnings, the legacy
  fixture upgrades to the golden output, the registry upgrade equals what
  `runProfileMigration` writes, and the session read path sees the same
  wallets;
- **rollback/retry**: the registry downgrade equals the batch rollback,
  v1 → v2 → v1 restores every legacy fixture, and re-running the migration is a
  no-op;
- **failure**: v3 is rejected on read and write, a profile with no resolvable
  wallet fails v2 validation, and the harness reports the round-trip loss for
  a v1 record that already carries v2-named fields;
- **authorization**: retiring v1 (`checkSchemaFloorRaise`) needs
  `schema:retire` and reports the remaining v1 profiles.

### Edge cases

- **Dual-wallet rollback.** A profile that linked a second wallet while on v2
  (`native-dual.v2.json`) loses `evmWalletAddress`/`wallets` on rollback. Only
  the primary `walletAddress` survives. Logins keep working through the
  primary wallet, but the second link has to be redone after rolling forward
  again. Export such profiles before rolling back if the links matter.
- **v1 records with v2-named fields.** The v1 → v2 step merges existing
  `wallets.*` values, and the rollback unsets the whole field. A v1 document
  that already had `wallets` would lose it on rollback. The harness flags this
  as a `round-trip` error for any such fixture. `runProfileMigration` never
  produces this shape, because it sets `wallets` and `schemaVersion: 2`
  together and its rollback unsets them together.
- **No wallet at all.** v2 `validate()` requires at least one resolvable
  wallet. `writeRecord("users", …)` refuses such a record instead of storing a
  profile nobody can log in with.

### Migration plan

Registering `users` adds read and write transforms. Nothing calls `readRecord`
or `writeRecord` for users at runtime yet, so existing contracts are
unchanged. Retiring v1 later follows the documented floor-raise flow: run
`npm run schema:compat -- --collection users --retire-below 2 --operator <id>`
against the database, backfill with `scripts/migrations/migrate-creator-profiles.mjs`
until it reports `safe: true`, and only then raise `PROFILE_SCHEMA_MIN`.
