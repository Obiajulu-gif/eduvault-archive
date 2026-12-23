import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  UnsupportedSchemaVersionError,
  getRecordSchema,
  listRecordSchemas,
  readRecord,
  writeRecord,
} from '../../src/lib/backend/schemaCompat.js';
import {
  SCHEMA_RETIRE_PERMISSION,
  checkAllRecordSchemas,
  checkRecordSchemaCompatibility,
  checkSchemaFloorRaise,
} from '../../src/lib/backend/schemaCompatHarness.js';
import {
  RECORD_SCHEMA_FIXTURES,
  USER_LEGACY_EVM_V2_GOLDEN,
  USER_SCHEMA_FIXTURES,
} from '../../src/lib/backend/schemaCompatFixtures.js';
import { checkCompatibilityCoverage, loadFixture, missingRequiredFields } from '../../src/lib/migrations/compatibility/matrix.js';
import { normalizeProfileForSession, runProfileMigration } from '../../src/lib/migrations/profileMigration.js';
import { PROFILE_MIGRATIONS, PROFILE_V2_FIELDS, buildProfileV2Fields } from '../../src/lib/migrations/profileSchemaVersions.js';

const { legacyEvm, legacyStellar, migrated, nativeDual, future } = USER_SCHEMA_FIXTURES;

// Minimal in-memory `users` + checkpoint store for runProfileMigration.
function migrationDb(users) {
  const rows = users.map((user, index) => ({ ...structuredClone(user), _id: { toString: () => String(index + 1).padStart(24, '0') } }));
  const checkpoints = new Map();
  const matches = (row, query) => {
    if (query.schemaVersion !== undefined) return row.schemaVersion === query.schemaVersion;
    if (query._id?.$gt) return row._id.toString() > query._id.$gt.toString();
    return true;
  };
  return {
    rows,
    collection(name) {
      if (name === 'users') {
        return {
          countDocuments: async (query) => rows.filter((row) => matches(row, query)).length,
          find: (query) => ({
            sort: () => ({
              limit: (n) => ({ toArray: async () => rows.filter((row) => matches(row, query)).slice(0, n) }),
            }),
          }),
          updateOne: async ({ _id }, { $set }) => {
            Object.assign(rows.find((row) => row._id === _id), structuredClone($set));
            return { modifiedCount: 1 };
          },
          updateMany: async (query, { $unset }) => {
            let modifiedCount = 0;
            for (const row of rows.filter((r) => matches(r, query))) {
              for (const field of Object.keys($unset)) delete row[field];
              modifiedCount += 1;
            }
            return { modifiedCount };
          },
        };
      }
      return {
        findOne: async ({ _id }) => checkpoints.get(_id) ?? null,
        updateOne: async ({ _id }, { $set }) => {
          checkpoints.set(_id, { ...(checkpoints.get(_id) || {}), ...$set });
          return { modifiedCount: 1 };
        },
        deleteOne: async ({ _id }) => {
          checkpoints.delete(_id);
          return { deletedCount: 1 };
        },
      };
    },
  };
}

const plain = (row) => {
  const { _id, ...rest } = row;
  void _id;
  return rest;
};

describe('creator profile schema fixtures (#1234) — normal path', () => {
  test('users is a registered record schema covered by the compatibility gate', () => {
    assert.ok(listRecordSchemas().some((s) => s.collection === 'users' && s.min === 1 && s.latest === 2));
    const report = checkAllRecordSchemas(RECORD_SCHEMA_FIXTURES);
    assert.equal(report.valid, true, JSON.stringify(report.results.flatMap((r) => r.errors)));
    const users = report.results.find((r) => r.collection === 'users');
    assert.deepEqual(users.warnings, [], 'every supported version has a stored fixture');
    assert.ok(users.checks >= 25);
  });

  test('a legacy EVM profile reads at latest exactly as the golden fixture', () => {
    assert.deepEqual(readRecord('users', legacyEvm), USER_LEGACY_EVM_V2_GOLDEN);
  });

  test('upgrading through the registry equals what the batch migration writes', async () => {
    for (const fixture of [legacyEvm, legacyStellar]) {
      const db = migrationDb([fixture]);
      await runProfileMigration(db, { batchSize: 10 });
      assert.deepEqual(plain(db.rows[0]), plain(readRecord('users', fixture)));
    }
  });

  test('the session read path sees the same wallets as the registry upgrade', () => {
    for (const fixture of [legacyEvm, legacyStellar, migrated, nativeDual]) {
      const upgraded = readRecord('users', fixture);
      const session = normalizeProfileForSession(fixture);
      assert.equal(session.stellarWalletAddress, upgraded.stellarWalletAddress);
      assert.equal(session.evmWalletAddress, upgraded.evmWalletAddress);
      assert.deepEqual(session.wallets, upgraded.wallets);
    }
  });

  test('matrix fixtures carry the fields each version requires', () => {
    assert.deepEqual(checkCompatibilityCoverage(), []);
    assert.deepEqual(missingRequiredFields('users', 1, loadFixture('users', 1)), []);
    assert.deepEqual(missingRequiredFields('users', 2, loadFixture('users', 2)), []);
    assert.deepEqual(missingRequiredFields('users', 2, readRecord('users', loadFixture('users', 1))), []);
  });
});

describe('creator profile schema fixtures (#1234) — rollback and retry', () => {
  test('rollback through the registry equals the batch rollback', async () => {
    const db = migrationDb([legacyStellar, legacyEvm]);
    await runProfileMigration(db, { batchSize: 1 });
    const upgraded = db.rows.map(plain);
    await runProfileMigration(db, { rollback: true });
    db.rows.forEach((row, index) => {
      const viaRegistry = readRecord('users', { ...upgraded[index] }, { targetVersion: 1 });
      const { schemaVersion, ...withoutVersion } = viaRegistry;
      assert.equal(schemaVersion, 1);
      assert.deepEqual(plain(row), withoutVersion);
    });
  });

  test('v1 → v2 → v1 restores every legacy fixture (no data loss on rollback)', () => {
    for (const fixture of [legacyEvm, legacyStellar]) {
      const restored = readRecord('users', readRecord('users', fixture), { targetVersion: 1 });
      assert.deepEqual({ ...restored, schemaVersion: 1 }, { ...fixture, schemaVersion: 1 });
    }
  });

  test('re-running the migration (retry / resumed backfill) is a no-op', async () => {
    const once = readRecord('users', legacyEvm);
    assert.deepEqual(readRecord('users', once), once);
    assert.deepEqual(writeRecord('users', once), once);
    const db = migrationDb([legacyEvm]);
    await runProfileMigration(db);
    const first = structuredClone(plain(db.rows[0]));
    await runProfileMigration(db, { checkpointCollection: 'fresh_checkpoints' });
    assert.deepEqual(plain(db.rows[0]), first);
  });

  test('the batch migration uses the shared transform and unsets exactly its fields', () => {
    assert.deepEqual(buildProfileV2Fields(legacyEvm), {
      stellarWalletAddress: USER_LEGACY_EVM_V2_GOLDEN.stellarWalletAddress,
      evmWalletAddress: USER_LEGACY_EVM_V2_GOLDEN.evmWalletAddress,
      wallets: USER_LEGACY_EVM_V2_GOLDEN.wallets,
      schemaVersion: 2,
    });
    const down = PROFILE_MIGRATIONS[2].down(migrated);
    for (const field of PROFILE_V2_FIELDS.filter((f) => f !== 'schemaVersion')) assert.equal(field in down, false);
  });

  test('edge case: rolling back a dual-wallet profile drops the second wallet (documented)', () => {
    const v1 = readRecord('users', nativeDual, { targetVersion: 1 });
    assert.equal(v1.walletAddress, nativeDual.walletAddress, 'primary wallet keeps logins working');
    assert.equal('evmWalletAddress' in v1, false);
  });
});

describe('creator profile schema fixtures (#1234) — failure path', () => {
  test('a profile from a newer deploy (v3) is rejected on read and write', () => {
    assert.throws(() => readRecord('users', future), UnsupportedSchemaVersionError);
    assert.throws(() => writeRecord('users', future), UnsupportedSchemaVersionError);
    assert.throws(() => readRecord('users', legacyEvm, { targetVersion: 3 }), UnsupportedSchemaVersionError);
  });

  test('a v2 profile without any resolvable wallet fails validation on write', () => {
    assert.throws(() => writeRecord('users', { _id: 'x', role: 'creator', walletAddress: '' }), /does not satisfy "users" schema v2/);
    assert.equal(PROFILE_MIGRATIONS[2].validate({ ...migrated, wallets: undefined }), false);
  });

  test('the harness catches a v1 record whose pre-existing v2-named fields would be lost on rollback', () => {
    const tainted = { ...legacyStellar, _id: 'tainted', wallets: { stellar: legacyStellar.walletAddress, evm: null, legacy: true } };
    const result = checkRecordSchemaCompatibility('users', { fixtures: [tainted] });
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.check === 'round-trip' && e.record === 'tainted'));
  });

  test('fixtures are never mutated by reads (inputs are frozen)', () => {
    for (const fixture of Object.values(USER_SCHEMA_FIXTURES)) assert.ok(Object.isFrozen(fixture));
    assert.doesNotThrow(() => readRecord('users', legacyEvm));
  });
});

describe('creator profile schema fixtures (#1234) — authorization path', () => {
  test('retiring v1 requires the schema:retire permission and counts stragglers read-only', async () => {
    assert.equal(getRecordSchema('users').min, 1);
    const stragglers = [legacyEvm, legacyStellar];
    const db = {
      collection: (name) => {
        assert.equal(name, 'users');
        return {
          countDocuments: async () => stragglers.length,
          find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => stragglers }) }) }),
        };
      },
    };
    await assert.rejects(
      checkSchemaFloorRaise({ db, collection: 'users', newMin: 2, actor: { id: 'op', permissions: [] } }),
      (e) => e.status === 403 && e.code === 'SCHEMA_RETIRE_FORBIDDEN',
    );
    const report = await checkSchemaFloorRaise({ db, collection: 'users', newMin: 2, actor: { id: 'op' }, authorize: () => true });
    assert.equal(report.safe, false);
    assert.equal(report.remaining, 2);
    assert.deepEqual(report.sampleIds, [legacyEvm._id, legacyStellar._id]);
    assert.equal(SCHEMA_RETIRE_PERMISSION, 'schema:retire');
  });
});
