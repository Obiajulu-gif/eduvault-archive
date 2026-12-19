# Signed Provenance Checks for Imported Data (#1277)

Signed provenance checks add cryptographic HMAC-SHA256 attestations on top of
the existing record provenance schema (`src/lib/backend/provenance.js`, #888) so
imported catalog batches are tamper-evident from ingestion onward.

Implementation: `src/lib/backend/signedProvenance.js`
Tests: `src/lib/backend/signedProvenance.test.js`

## Attestation Envelope

Every signed import provenance record preserves the existing `schemaVersion`,
`kind`, `origin`, `transform`, `actor`, `recordedAt`, and `revisions` fields and
attaches an `attestation` object:

- `version`: `"provenance-attestation.v1"`
- `algorithm`: `"HMAC-SHA256"`
- `keyId`: Key ID from `PROVENANCE_SIGNING_KEYS`
- `importBatchId`: Bound to `provenance.origin.importBatchId`
- `originDigest`: SHA-256 of canonical `{ schemaVersion, kind, origin, transform }`
- `payloadDigest`: SHA-256 of canonical imported payload (excluding `_id`, `provenance`, `attestation`)
- `nonce`: Per-record nonce used to detect replays within a batch
- `signedAt`: ISO-8601 timestamp checked against `maxClockSkewMs` (default 5 min)
- `signer`: `{ id, role }`
- `signature`: Base64url HMAC-SHA256 over the canonical attestation body

## Authorization

- **Sign / Import**: `admin`, `importer`, `curator`, `system`, or permissions `imports:write`, `catalog:manage`, `*`.
- **Verify**: `admin`, `auditor`, `importer`, `curator`, `maintainer`, `system`, or permissions `imports:read`, `imports:write`, `*`.
- **Rollback**: `admin`, `maintainer`, `system`, or permissions `catalog:manage`, `*`.

## Edge Cases, Recovery, and Rollback

1. **Tampering**: Any change to the imported payload (`payload_tampered`) or to
   `provenance.origin` / `transform` (`origin_tampered`) fails verification and
   quarantines the record before persistence.
2. **Replay protection**: Passing a `seenNonces` set (automatic inside
   `verifyAndAcceptImportBatch`) rejects duplicate nonces with `replay_detected`.
3. **Clock skew**: Signatures dated beyond `now + maxClockSkewMs` are rejected
   with `future_timestamp`.
4. **Transient persistence failures**: `verifyAndAcceptImportBatch` retries
   errors with `retryable: true` up to `maxRetries` times.
5. **Atomic rollback**: When `atomic: true`, a permanent write failure triggers
   reverse-order `rollbackRecord` calls for every previously persisted record in
   the batch and surfaces any `rollbackFailures` explicitly.
6. **Key rotation & revocation**: Keep old keys in `PROVENANCE_SIGNING_KEYS`
   during rotation; add compromised keys to `PROVENANCE_REVOKED_KEY_IDS` to fail
   verification immediately (`key_revoked`).

## Migration Plan

1. **Phase 1 (Dual-read compatibility)**: Deploy with `PROVENANCE_SIGNING_KEYS`
   and `PROVENANCE_ACTIVE_KEY_ID` configured, signing all new imports while
   enabling `allowLegacyUnsigned: true` only for historical read verification.
2. **Phase 2 (Strict ingestion)**: Keep `allowLegacyUnsigned: false` (default)
   on all import endpoints so unsigned batches fail closed.
3. **Phase 3 (Optional backfill)**: Existing `provenance` documents remain valid
   without schema migration; operators can backfill attestations per
   `importBatchId` if retroactive verification is required.
