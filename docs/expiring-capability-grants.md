# Expiring Capability Grants for Sensitive Actions

Module: `src/lib/auth/capabilityGrants.js`
Tests: `src/lib/auth/__tests__/capabilityGrantLedger.test.js`
Related: [expiring-capability-tokens.md](./expiring-capability-tokens.md)

## Why grants, in addition to tokens

`sensitiveCapabilityToken.js` mints stateless, signed, single-use tokens. Tokens prove that *someone* was allowed to do something, but the server keeps no record of the authorization itself. Capability **grants** are the server-side ledger:

| Concern | Token | Grant |
|---|---|---|
| Who issued it, and why | not recorded | `grantorId`, `reason`, audit events |
| Uses | 1 | 1 to `MAX_USES_LIMIT` (25) |
| Revoke everything for a user | not possible | `revokeAllForGrantee()` |
| Renew without re-issuing | no | `renew()`, capped by absolute lifetime |
| Roll back a use when the action fails | no | `releaseUse()` / `withGrant()` |
| Safe retries | nonce replay check | `operationId` dedupe + idempotent issuance |

Both use the same `SENSITIVE_ACTIONS` taxonomy and TTL bounds (`MIN_CAPABILITY_TTL_MS` to `MAX_CAPABILITY_TTL_MS`).

## Lifecycle

```text
grant() ──► active ──► beginUse() ──► commitUse()   ──► exhausted (when uses run out)
              │                  └──► releaseUse()  ──► use returned (rollback, retry allowed)
              ├──► renew()       extends expiresAt, never past lifetimeEndsAt
              ├──► revoke() / revokeAllForGrantee() ──► revoked
              └──► clock passes expiresAt            ──► expired
```

Status is refreshed lazily on every read and by `sweep()`, so no background job is needed for correctness. `sweep()` only prunes terminal grants after `terminalRetentionMs` (default 24h).

## Usage

```js
import { createCapabilityGrantService, formatCapabilityGrantError } from '@/lib/auth/capabilityGrants';

const grants = createCapabilityGrantService({ onAudit: (e) => auditLog.write(e) });

// 1. Issue (admin to operator, or a user to themselves after step-up)
const issued = grants.grant({
  grantor: session.user,            // { id, role, reauthenticatedAt }
  granteeId: 'operator-1',          // omit to self-grant
  action: SENSITIVE_ACTIONS.REFUND_INITIATE,
  target: purchaseId,
  constraints: { maxAmount: 50, currency: 'USDC' },
  maxUses: 1,
  idempotencyKey: request.headers.get('idempotency-key'),
});

// 2. Exercise inside the protected handler
const outcome = await grants.withGrant(
  grantId,
  { actor: session.user, action: SENSITIVE_ACTIONS.REFUND_INITIATE, target: purchaseId,
    constraints: { amount, currency }, operationId: refundRequestId },
  () => refunds.initiate(purchaseId, amount),
);
if (!outcome.ok) return Response.json(formatCapabilityGrantError(outcome), { status: outcome.status });
```

## Authorization rules

| Grantor | Allowed |
|---|---|
| `admin` | Any action, any grantee, wildcard target `*`. Except `role:escalate` and `payout:settle`, which cannot be self-granted (a second admin must issue them). |
| Non-admin | Self-grants only. Never admin-only actions (`payout:settle`, `quarantine:override`, `role:escalate`, `maintainer:elevated_confirmation`). Owner-scoped actions need `resourceOwnerId === grantor`. `payout:request` needs role `creator`. Requires `reauthenticatedAt` within `STEP_UP_WINDOW_MS` (5 min). |

Use: the actor must equal `granteeId`; `action`/`target` must match (unless the grant target is `*`); constraints are enforced (`maxAmount` caps a non-negative finite `amount`, `currency` is case-insensitive, any other key must match exactly).

Revoke: grantor, grantee or any admin. Renew: grantor (with step-up) or any admin.

## Error codes

| Code | HTTP | Retryable | Meaning / client action |
|---|---|---|---|
| `CAPABILITY_GRANT_INVALID_INPUT` | 400 | no | Bad action, target, ttl, maxUses or constraints |
| `CAPABILITY_GRANT_UNAUTHENTICATED` | 401 | no | No actor identity |
| `CAPABILITY_GRANT_STEP_UP_REQUIRED` | 401 | yes | Re-authenticate, then retry (`supportAction: reauthenticate`) |
| `CAPABILITY_GRANT_EXPIRED` | 401 | yes | Request a new grant (`request_new_grant`) |
| `CAPABILITY_GRANT_REVOKED` | 401 | no | Grant was revoked |
| `CAPABILITY_GRANT_FORBIDDEN` | 403 | no | Policy denies issuing / revoking / renewing |
| `CAPABILITY_GRANT_SCOPE_MISMATCH` | 403 | no | Wrong actor, action or target |
| `CAPABILITY_GRANT_CONSTRAINT_VIOLATION` | 403 | no | Amount / currency / constraint outside grant |
| `CAPABILITY_GRANT_EXHAUSTED` | 403 | no | All uses committed |
| `CAPABILITY_GRANT_LIFETIME_EXCEEDED` | 403 | no | Renewal would pass the absolute lifetime |
| `CAPABILITY_GRANT_NOT_FOUND` | 404 | no | Unknown or pruned grant |
| `CAPABILITY_GRANT_IDEMPOTENCY_CONFLICT` | 409 | no | Same idempotency key, different parameters |
| `CAPABILITY_GRANT_OPERATION_IN_PROGRESS` | 409 | yes | Same `operationId` in flight, or all uses reserved |
| `CAPABILITY_GRANT_USE_NOT_FOUND` | 409 | no | Commit/release of a settled or lapsed reservation |
| `CAPABILITY_GRANT_CAPACITY_EXCEEDED` | 429 | yes | Too many active grants for this grantee |

`formatCapabilityGrantError()` returns the same envelope shape as `formatCapabilityError()` for tokens.

## Edge cases

- **Expiry boundary**: a grant is usable while `now < expiresAt`; at `now === expiresAt` it is expired.
- **Renewal**: only active grants can be renewed. Renewal never shortens a grant and never extends it past `lifetimeEndsAt = createdAt + MAX_GRANT_LIFETIME_MS` (4h). Once capped, further renewals return `LIFETIME_EXCEEDED`.
- **Concurrent callers**: pending reservations count against `maxUses`, so N parallel `beginUse` calls on a grant with M uses yield at most M reservations.
- **Retry of a committed operation**: `beginUse` with an `operationId` that already committed returns `{ ok: true, duplicate: true }` and does not run or count the action again, even after the grant has expired or been exhausted.
- **Revoked while in flight**: new uses are blocked immediately, but `commitUse` of an existing reservation still succeeds, because the action has already happened and the ledger must reflect it.
- **Step-up clock skew**: `reauthenticatedAt` more than 60s in the future is rejected.
- **Audit privacy**: audit events carry ids, action, target and counters only; constraint values are never emitted. A throwing audit sink never blocks authorization.

## Recovery and rollback

- **Guarded action fails**: `withGrant` calls `releaseUse` and re-throws. The use is returned, so the caller may retry (ideally with the same `operationId`).
- **Process crashes between reserve and commit**: the reservation lease (`DEFAULT_USE_LEASE_MS`, 60s) lapses and the use is **counted as consumed** (`capability_grant.use_lease_expired`). The outcome is unknown, so the ledger fails closed rather than risk running a sensitive action twice. To recover, verify the downstream state (e.g. refund ledger), then have an admin issue a fresh grant if the action did not happen.
- **Compromised account / session revoked / suspension**: call `revokeAllForGrantee(userId, { reason })` from those flows.
- **Rolling back this feature**: grants are additive. Routes that adopt `withGrant` can revert to token-only checks by removing the call. No existing exports, token formats or contracts change.

## Migration plan

No existing contract changes. `sensitiveCapabilityToken.js` is untouched and remains the stateless path. The default store is in-memory (per process); for multi-instance deployments, pass a `store` with the same `get/set/delete/values/size` interface backed by the database. In that case reservations must be updated atomically (for example a conditional update on `usesCommitted + pending < maxUses`). Adopt it route by route, starting with refund initiation and payout settlement.
