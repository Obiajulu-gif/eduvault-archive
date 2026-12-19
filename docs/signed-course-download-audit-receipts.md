# Signed Course-Download Audit Receipts (#1202)

Signed course-download audit receipts provide portable, tamper-evident proof of
course and material download decisions without exposing raw capability tokens or
signed storage gateway URLs.

Implementation: `src/lib/downloads/downloadAuditReceipt.js`
Tests: `src/lib/downloads/downloadAuditReceipt.test.js`

## Contract & Compatibility

- Existing `download_access_log` writes (`src/lib/downloads/accessLog.js`) and
  signed download capability tokens (`src/lib/downloads/signedDownloadAuth.js`)
  remain unchanged.
- Receipts are stored separately in `download_audit_receipts`, keyed uniquely by
  `downloadId`.
- Buyers are represented by `buyerHash = sha256(lowercase(buyerAddress))` so
  receipts can be verified without revealing raw PII or wallet addresses to third
  parties.
- Sensitive fields (`capabilityToken`, `signedUrl`) are never included in the
  signed receipt body.

## Configuration

| Environment variable | Purpose |
| --- | --- |
| `DOWNLOAD_RECEIPT_KEYS` | Comma-separated `kid:<base64-secret>` entries (each >= 32 decoded bytes) |
| `DOWNLOAD_RECEIPT_ACTIVE_KEY_ID` | Active `kid` used for new signatures |
| `DOWNLOAD_RECEIPT_REVOKED_KEY_IDS` | Optional comma-separated revoked `kid`s |

## Authorization Rules

- **Issue / Read**: Allowed for the entitled buyer, the course creator, `admin`,
  `auditor`, `system`, or callers holding `*` / `downloads:audit` permissions.
- **Revoke & Reissue**: Restricted strictly to `admin`, `auditor`, `system`, or
  callers with `*` / `downloads:audit`.

## Edge Cases, Recovery, and Rollback

1. **Missing or revoked active key**: Issuance fails closed (`SERVICE_UNAVAILABLE`)
   and never emits an unsigned receipt.
2. **Idempotent retries**: Re-submitting the same `downloadId` with matching
   `courseId`, `buyerHash`, and `outcome` returns the original stored receipt
   (`idempotentReplay: true`).
3. **Conflicting replay**: Re-submitting the same `downloadId` with different
   metadata throws `CONFLICT_STATE` (HTTP 409).
4. **Transient storage failures**: `createDownloadAuditReceiptStore` retries
   errors marked `retryable: true` up to `maxRetries` times before surfacing the
   failure.
5. **Key compromise / rollback**:
   - Add the new key to `DOWNLOAD_RECEIPT_KEYS`, set
     `DOWNLOAD_RECEIPT_ACTIVE_KEY_ID` to the new key, and add the compromised
     key ID to `DOWNLOAD_RECEIPT_REVOKED_KEY_IDS`.
   - Call `revokeAndReissue()` for affected `downloadId`s. The replacement
     receipt links `supersedesReceiptId` to the prior `receiptId`, preserving
     audit chain continuity without deleting historical records.
   - To roll back a non-compromised rotation, restore
     `DOWNLOAD_RECEIPT_ACTIVE_KEY_ID` to the previous key ID while keeping both
     keys in `DOWNLOAD_RECEIPT_KEYS`.

## Migration Plan

1. Deploy code with `DOWNLOAD_RECEIPT_KEYS` and `DOWNLOAD_RECEIPT_ACTIVE_KEY_ID`
   configured in production secrets.
2. Create a unique index on `download_audit_receipts.downloadId` before enabling
   persistent writes.
3. Historical `download_access_log` entries require no backfill; receipts apply
   prospectively and can be backfilled per `downloadId` if needed.
