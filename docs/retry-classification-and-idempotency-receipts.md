# Retry Classification & Idempotency Receipts

Issues: **#1280** (retry classification for third-party failures) and **#1286**
(idempotency receipts for high-risk mutations).

| Module | Purpose |
| --- | --- |
| `src/lib/resilience/retryClassification.js` | Classify any provider failure; bounded, jittered retries; operator override for ambiguous outcomes |
| `src/lib/backend/idempotencyReceipts.js` | Actor-scoped, signed receipts on top of `withIdempotency`; outcome-unknown fencing |
| `src/lib/stellar/horizonClient.js` | Horizon failover now delegates to the classifier |
| `src/app/api/admin/refunds/retry/route.js` | First endpoint behind receipts (opt-in) |

---

## 1. Retry classification (#1280)

### Categories

| Category | Retryable | Typical triggers | Stable code |
| --- | --- | --- | --- |
| `transient` | yes | 503, `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`; any 5xx/reset **if idempotent** | family code¹ |
| `rate_limited` | yes | 429 (`Retry-After` honoured) | family code¹ |
| `timeout` | yes | `ETIMEDOUT`, `TimeoutError`, 408/504 — **idempotent only** | family code¹ |
| `ambiguous` | **no** | timeout, reset, 500/502/504 on a **non-idempotent** call | `UPSTREAM_OUTCOME_UNKNOWN` |
| `credentials` | **no** | provider 401 / 403 / 407 | `UPSTREAM_CREDENTIALS_REJECTED` |
| `permanent` | **no** | 400/404/409/410/413/422, other 5xx, `retryable: false` | `UPSTREAM_REQUEST_REJECTED` |
| `unknown` | **no** | `TypeError`, unrecognised shapes (bugs) | `INTERNAL` |

¹ `horizon`/`stellar`/`soroban` → `BLOCKCHAIN_RPC_UNAVAILABLE`;
`pinata`/`ipfs`/`blob`/`storage` → `STORAGE_UNAVAILABLE`; otherwise `SERVICE_UNAVAILABLE`.

Precedence, first match wins: an already-classified `ThirdPartyFailureError` →
our own `AppError` (its `retryable` flag is authoritative, its `status` is ignored
because it is *our* status) → explicit `retryable: false` → Stellar definitive
rejection (`tx_bad_seq`, `tx_too_late`, `tx_insufficient_fee`) → HTTP status →
network error code / timeout → unknown.

### The idempotency question

The key input is `idempotent` (default **false**). The classifier separates
*"the provider never received the request"* (connection refused, DNS, 429, 503:
always safe) from *"the request was sent and we never heard back"* (timeout,
reset, 500/502/504). The second kind is retryable only when repeating the call
cannot duplicate its effect. Otherwise it becomes `ambiguous` and requires
reconciliation. This generalises the rule `refundService.js` already applies to
Horizon submissions.

### Usage

```js
import { executeWithRetry } from '@/lib/resilience/retryClassification';

const pin = await executeWithRetry(() => pinata.upload.file(file), {
  provider: 'pinata', operation: 'upload', idempotent: false,
  maxAttempts: 3, maxTotalDelayMs: 10_000,
});
```

On failure it throws `ThirdPartyFailureError` with `code`, `status: 502`,
`retryable`, `requiresReconciliation`, `classification`, `attempts` and the raw
`cause`. `retryable === false` makes the side-effect dispatcher and outbox
dead-letter immediately, with no changes on their side. `toAppError()` gives a
user-safe error for API responses.

### Authorization

* `describeClassification(c, { actor })`: everyone sees category, code and retry
  guidance. Provider status/codes and the internal reason require
  `operations:read`.
* `authorizeAmbiguousRetry({ actor, classification, reconciliation })` checks:
  authenticated (401), then `operations:retry_override` (403; only `admin` has
  it via `*`, service tokens do not), then the failure really is ambiguous
  (`CONFLICT_STATE`), then evidence (`outcome: applied | not_applied` plus
  `evidenceRef`, else `VALIDATION_FIELD`). It returns an audit-ready decision
  and mutates nothing.

### Horizon failover behaviour change

`withFailover` calls are idempotent: reads, plus resubmission of the *same*
signed envelope, which Stellar applies at most once. Compared with the old
heuristic it now **also** fails over on `500`, `EAI_AGAIN`, `ENOTFOUND` and
undici socket errors. It still does **not** fail over on definitive 4xx, on
`tx_bad_seq` (another node would reject the same envelope; the caller must
rebuild), or on 401/403. Everything the old heuristic failed over on still
fails over (pinned in `horizonClient.retryClassification.test.js`).

---

## 2. Idempotency receipts (#1286)

### What receipts add over `withIdempotency`

1. **Actor + operation scoping.** The storage key is
   `sha256(operation ␀ actorId ␀ key)`. Raw keys are global in
   `withIdempotency`, so two callers choosing the same key would collide, and the
   second would be handed the first's stored response. With receipts they get
   independent executions.
2. **Authorization before lookup.** The caller is authenticated and checked for
   the operation's permission before any stored outcome is read, so nothing can be
   probed or replayed by a caller who couldn't perform the mutation.
3. **A signed receipt.** HMAC-SHA256 over the canonical fields (`receiptId`,
   `operation`, `actorId`, `idempotencyKey`, `payloadHash`, `status`,
   `responseHash`, `issuedAt`, `expiresAt`). Replays return the same receipt.
   A stored outcome that fails verification is **never** replayed (`INTERNAL`).
4. **Outcome-unknown fencing.** See below.
5. **Retention.** Receipts last 7 days by default (`ttlMs`), longer than the 24h
   idempotency record, so late retries still replay.

### Lifecycle

```
(none) ─ execute ok ───────────────▶ completed ─ retry ─▶ replay (same receipt, same status/body)
   │   ─ fails, not ambiguous ─────▶ failed ──── retry ─▶ execute again
   │   ─ fails, ambiguous (#1280) ─▶ outcome_unknown ─ retry ─▶ 502 UPSTREAM_OUTCOME_UNKNOWN
   │                                    ├ operator: not_applied ─▶ superseded ─▶ next retry executes
   │                                    └ operator: applied ─────▶ completed (operator-supplied response)
```

### Registered high-risk mutations

`HIGH_RISK_MUTATIONS` in `idempotencyReceipts.js` (additive; register new ones there):

| Operation | Permission | Wired into |
| --- | --- | --- |
| `refund.retry` | `admin:access` | `POST /api/admin/refunds/retry` |
| `refund.approve` | `admin:access` | not yet, see *Follow-ups* |
| `payout.reconcile` | `admin:access` | not yet |
| `creator.payout.request` | `creator:payouts:manage` | not yet |
| `ownership.transfer` | `creator:manage` | not yet |

### HTTP contract: `POST /api/admin/refunds/retry`

Opt-in. Send `Idempotency-Key: <8–128 chars of [A-Za-z0-9._:-]>` (or the
`idempotencyKey` body field).

| Situation | Response |
| --- | --- |
| No key | **unchanged** legacy behaviour |
| First call | original status/body plus `idempotencyReceipt`; headers `Idempotency-Receipt: ikr_…`, `Idempotency-Replayed: false` |
| Same key + same payload | identical status/body/receipt, `Idempotency-Replayed: true`; the workflow does not run |
| Same key + different payload | `409 CONFLICT_IDEMPOTENCY_KEY` (problem+json) |
| Concurrent duplicate | `409 CONFLICT_IN_PROGRESS` (retryable) |
| Malformed key | `400 VALIDATION_FIELD` |
| Previous attempt outcome-unknown | `502 UPSTREAM_OUTCOME_UNKNOWN` (not retryable) |

Payload hashed for conflict detection: `{ refundId, reason }`.

---

## Edge cases

* **Receipt write fails after the mutation succeeded.** The call errors, but the
  underlying `idempotency_keys` record is `completed`. The next retry replays it
  and issues the missing receipt. The mutation never runs twice.
* **Concurrent retry while the first attempt is failing.** The failure receipt is
  written *inside* the claimed handler, while the claim is still `in_progress`.
  A concurrent retry sees `CONFLICT_IN_PROGRESS`, never a `failed` key it could
  re-run.
* **Outcome-unknown receipt write also fails** (database down at the same moment
  the provider timed out). This is the residual risk: the key falls back to plain
  `withIdempotency` "failed → retry" semantics. The handler's error is still
  thrown unchanged. Downstream guards (refund state machine, Stellar sequence
  numbers) remain the last line of defence.
* **Two operators resolve the same receipt.** The update is conditional on
  `status: outcome_unknown`. The second gets `CONFLICT_STATE`.
* **Signing secret missing.** Fails closed with `INTERNAL` before the handler runs.
  The route then answers 500, and only requests that carry a key are affected.
* **Rotating `IDEMPOTENCY_RECEIPT_SECRET`.** Outstanding `completed` receipts stop
  verifying, so retries of them return `INTERNAL` rather than an unverifiable
  replay. Rotate during low traffic, or wait out the TTL.
* **Unknown handler errors (`TypeError`, ...)** are recorded `failed`, not
  `outcome_unknown`. Retrying a bug is allowed, but locking a key on every bug
  would strand legitimate retries.
* **Expired receipts** are deleted on read (conditional on `receiptId`) and the
  call re-executes.

## Recovery & rollback

* **Resolve an outcome-unknown receipt:** reconcile with the provider (e.g. look up
  the Stellar tx hash), then call `resolveOutcomeUnknownReceipt(db, { receiptId,
  actor, reconciliation: { outcome, evidenceRef }, response? })`. `applied`
  requires the `response` to replay.
* **Disable receipts on the endpoint:** clients stop sending `Idempotency-Key`.
  No server change is needed.
* **Roll back the code:** revert the PR. The `idempotency_receipts` collection is
  additive and can be dropped. `idempotency_keys` entries use a `receipt:` prefix
  and expire on their normal 24h TTL. Horizon failover reverts to the old
  heuristic.

## Migration / configuration

* New optional env var `IDEMPOTENCY_RECEIPT_SECRET`, which falls back to
  `JWT_SECRET`. It is registered in the config contract (distinct-secret rule)
  and the drift detector (redacted, per-environment).
* New collection `idempotency_receipts`. Recommended indexes (create during deploy):

  ```js
  db.idempotency_receipts.createIndex({ receiptId: 1 }, { unique: true })
  db.idempotency_receipts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
  ```
* New stable error codes (additive): `UPSTREAM_OUTCOME_UNKNOWN`,
  `UPSTREAM_CREDENTIALS_REJECTED`, `UPSTREAM_REQUEST_REJECTED` (all 502,
  non-retryable).
* New permission string `operations:retry_override`. No role grants it except
  `admin` (`*`).

## Follow-ups

* `src/app/api/admin/refunds/approve`, `.../refunds/reject`, `.../moderation`
  and `.../users/{role,suspend}` import `@/lib/admin/approval`, which does not
  exist in the repository (introduced by #833). `refund.approve` is registered
  but not wired until that module lands.
* Adopt `executeWithRetry` in the Pinata, SMTP and webhook senders.
