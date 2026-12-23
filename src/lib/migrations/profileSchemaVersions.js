/**
 * Creator profile (`users`) schema versions (#1234).
 *
 * The dual-wallet profile migration (#747, `profileMigration.js`) moved users
 * from v1 (a single `walletAddress`) to v2 (`stellarWalletAddress`,
 * `evmWalletAddress`, `wallets`). Until now the transform lived only inside
 * the batch job, so nothing proved that a v1 record could be read as v2, that
 * rolling back restored the v1 shape, or that a v3 record from a newer deploy
 * was refused. These pure transforms are the single definition used by:
 *
 *   - the batch migration and its rollback (`runProfileMigration`),
 *   - the record schema registry (`schemaCompat.js`, collection `users`),
 *   - the compatibility fixtures and harness (`npm run schema:compat`).
 *
 * No imports, no I/O: safe to load anywhere.
 */

export const PROFILE_SCHEMA_MIN = 1;
export const PROFILE_SCHEMA_LATEST = 2;

/** Fields the v1 -> v2 step adds and the rollback removes. */
export const PROFILE_V2_FIELDS = Object.freeze(['stellarWalletAddress', 'evmWalletAddress', 'wallets', 'schemaVersion']);

const STELLAR_ACCOUNT = /^G[A-Z0-9]{55}$/;
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;

/**
 * Derive the wallet fields of a profile from whatever representation it has.
 * Shared with `normalizeProfileForSession` so the read path and the migration
 * can never disagree.
 */
export function deriveProfileWallets(user) {
  const primaryAddress =
    user.walletAddress || user.stellarWalletAddress || user.evmWalletAddress || user.wallets?.stellar || user.wallets?.evm || '';
  const isStellar = STELLAR_ACCOUNT.test(primaryAddress);
  const isEvm = EVM_ADDRESS.test(primaryAddress);

  const stellarWalletAddress = user.stellarWalletAddress || user.wallets?.stellar || (isStellar ? primaryAddress : null);
  const evmWalletAddress = user.evmWalletAddress || user.wallets?.evm || (isEvm ? primaryAddress.toLowerCase() : null);

  return {
    primaryAddress,
    stellarWalletAddress,
    evmWalletAddress,
    wallets: {
      stellar: stellarWalletAddress,
      evm: evmWalletAddress,
      ...(user.wallets || {}),
    },
  };
}

/** The `$set` the v1 -> v2 batch migration applies to one stored profile. */
export function buildProfileV2Fields(doc) {
  const { stellarWalletAddress, evmWalletAddress, wallets } = deriveProfileWallets(doc);
  return { stellarWalletAddress, evmWalletAddress, wallets, schemaVersion: 2 };
}

export const PROFILE_MIGRATIONS = Object.freeze({
  2: Object.freeze({
    up: (doc) => ({ ...doc, ...buildProfileV2Fields(doc) }),
    // Mirrors the batch rollback, which `$unset`s exactly these fields.
    down: (doc) => {
      const out = { ...doc };
      for (const field of PROFILE_V2_FIELDS) delete out[field];
      return { ...out, schemaVersion: 1 };
    },
    validate: (doc) =>
      doc?.schemaVersion === 2 &&
      typeof doc.walletAddress === 'string' &&
      doc.walletAddress.length > 0 &&
      'stellarWalletAddress' in doc &&
      'evmWalletAddress' in doc &&
      Boolean(doc.wallets) &&
      typeof doc.wallets === 'object' &&
      'stellar' in doc.wallets &&
      'evm' in doc.wallets &&
      // At least one wallet must be resolvable or logins would break.
      Boolean(doc.stellarWalletAddress || doc.evmWalletAddress),
  }),
});
