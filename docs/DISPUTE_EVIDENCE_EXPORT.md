# Payout Dispute Evidence Export (`#1201`)

## Overview
`exportPayoutDisputeEvidence` in `src/lib/disputeEvidenceExport.js` produces a redacted JSON bundle for payout disputes.

## Authorization & Privacy
- Only `admin`, `arbiter`, and `auditor` roles may export dispute evidence.
- Sensitive PII keys (`email`, `phone`, `ssn`, `taxId`, `bankAccount`, `walletSecret`, `ipAddress`) are replaced with `"[REDACTED]"` recursively, and their paths are recorded in `redactedFields`.

## Edge Cases & Recovery
- **Transient fetch failures:** `fetchEvidence` is retried up to `maxRetries` (default `2`) before propagating the error.
- **Rollback:** Export is read-only and stateless; failed exports leave no partial artifacts.
