# Creator profile (`users`) compatibility fixtures (#1234)

Frozen, stored-shape `users` records for the dual-wallet profile migration
(#747). They are registered in `src/lib/backend/schemaCompatFixtures.js` and
checked by the registry-driven harness (`npm run schema:compat`) and
`tests/backend/profile-schema-compat-fixtures.test.mjs`.

| File | Stored at | Why it exists |
| --- | --- | --- |
| `legacy-evm.v1.json` | v1 (no `schemaVersion`) | Pre-versioning EVM profile with a mixed-case address. Covers "missing schemaVersion means v1" and EVM lower-casing on upgrade. |
| `legacy-stellar.v1.json` | v1 (explicit) | Stellar profile that declares `schemaVersion: 1`. |
| `migrated.v2.json` | v2 | Shape `runProfileMigration` writes for a Stellar profile. Covers v2 → v1 pinned reads (rollback). |
| `native-dual.v2.json` | v2 | Profile with both wallets linked. Rolling it back drops `evmWalletAddress`: see the edge cases in docs/schema-migration-compatibility-matrix.md. |
| `future.v3.json` | v3 | Written by a newer deploy. Must be rejected on read and write, never partially interpreted. |
| `legacy-evm.v2.golden.json` | — | Expected output of reading `legacy-evm.v1.json` at the latest version. Any change to the v1 → v2 transform fails the golden test and must be reviewed as a contract change. |

Rules: fixed ids and ISO timestamps, no randomness, no real personal data.
The wallet addresses are synthetic test values.
