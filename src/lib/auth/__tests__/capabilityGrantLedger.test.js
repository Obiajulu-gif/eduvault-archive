import { describe, it, expect, beforeEach } from 'vitest';
import {
  createCapabilityGrantService,
  createCapabilityGrantStore,
  formatCapabilityGrantError,
  GRANT_STATUS,
  GRANT_ERROR_CODES,
  MAX_GRANT_LIFETIME_MS,
  MAX_USES_LIMIT,
  STEP_UP_WINDOW_MS,
  DEFAULT_USE_LEASE_MS,
} from '../capabilityGrants.js';
import { SENSITIVE_ACTIONS, MAX_CAPABILITY_TTL_MS, MIN_CAPABILITY_TTL_MS } from '../sensitiveCapabilityToken.js';

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

let clock;
let events;
let service;

const admin = { id: 'admin-1', role: 'admin' };
const admin2 = { id: 'admin-2', role: 'admin' };
const creator = () => ({ id: 'creator-1', role: 'creator', reauthenticatedAt: clock.t });
const learner = () => ({ id: 'learner-1', role: 'learner', reauthenticatedAt: clock.t });
const operator = { id: 'operator-1', role: 'admin' };

function advance(ms) {
  clock.t += ms;
}

function adminGrant(overrides = {}) {
  return service.grant({
    grantor: admin,
    granteeId: operator.id,
    action: SENSITIVE_ACTIONS.REFUND_INITIATE,
    target: 'purchase-1',
    ...overrides,
  });
}

beforeEach(() => {
  clock = { t: T0 };
  events = [];
  service = createCapabilityGrantService({
    store: createCapabilityGrantStore(),
    now: () => clock.t,
    onAudit: (event) => events.push(event),
  });
});

describe('normal path', () => {
  it('issues an active grant with per-action default TTL and audit event', () => {
    const res = adminGrant();
    expect(res.ok).toBe(true);
    expect(res.grant.status).toBe(GRANT_STATUS.ACTIVE);
    expect(res.grant.expiresAt).toBe(T0 + 10 * 60 * 1000);
    expect(res.grant.usesRemaining).toBe(1);
    expect(events.map((e) => e.type)).toContain('capability_grant.issued');
  });

  it('reserves, commits and exhausts a single-use grant', () => {
    const { grant } = adminGrant();
    const reservation = service.beginUse(grant.grantId, {
      actor: operator,
      action: SENSITIVE_ACTIONS.REFUND_INITIATE,
      target: 'purchase-1',
    });
    expect(reservation.ok).toBe(true);
    expect(service.get(grant.grantId).usesPending).toBe(1);

    const committed = service.commitUse(grant.grantId, reservation.useId);
    expect(committed.ok).toBe(true);
    expect(committed.grant.status).toBe(GRANT_STATUS.EXHAUSTED);

    const again = service.beginUse(grant.grantId, { actor: operator });
    expect(again.ok).toBe(false);
    expect(again.code).toBe(GRANT_ERROR_CODES.EXHAUSTED);
  });

  it('allows multiple uses up to maxUses', async () => {
    const { grant } = adminGrant({ maxUses: 3 });
    for (let i = 0; i < 3; i += 1) {
      const res = await service.withGrant(grant.grantId, { actor: operator }, async () => i);
      expect(res.ok).toBe(true);
      expect(res.result).toBe(i);
    }
    expect(service.get(grant.grantId).status).toBe(GRANT_STATUS.EXHAUSTED);
  });

  it('check() verifies without consuming', () => {
    const { grant } = adminGrant();
    expect(service.check(grant.grantId, { actor: operator, target: 'purchase-1' }).ok).toBe(true);
    expect(service.check(grant.grantId, { actor: operator }).ok).toBe(true);
    expect(service.get(grant.grantId).usesCommitted).toBe(0);
  });

  it('bounds requested TTL to the token module limits', () => {
    expect(adminGrant({ ttlMs: 1 }).grant.expiresAt).toBe(T0 + MIN_CAPABILITY_TTL_MS);
    expect(adminGrant({ ttlMs: 10 * MAX_CAPABILITY_TTL_MS }).grant.expiresAt).toBe(T0 + MAX_CAPABILITY_TTL_MS);
  });

  it('lists active grants for a grantee in deterministic order', () => {
    adminGrant({ target: 'a' });
    advance(1);
    adminGrant({ target: 'b' });
    const list = service.listForGrantee(operator.id);
    expect(list.map((g) => g.target)).toEqual(['a', 'b']);
  });
});

describe('expiry', () => {
  it('expires at expiresAt and reports a retryable error suggesting a new grant', () => {
    const { grant } = adminGrant({ ttlMs: 60_000 });
    advance(60_000);
    const res = service.beginUse(grant.grantId, { actor: operator });
    expect(res.ok).toBe(false);
    expect(res.code).toBe(GRANT_ERROR_CODES.EXPIRED);
    expect(res.retryable).toBe(true);
    expect(res.supportAction).toBe('request_new_grant');
    expect(service.get(grant.grantId).status).toBe(GRANT_STATUS.EXPIRED);
    expect(events.some((e) => e.type === 'capability_grant.expired')).toBe(true);
  });

  it('is still usable one millisecond before expiry', () => {
    const { grant } = adminGrant({ ttlMs: 60_000 });
    advance(59_999);
    expect(service.beginUse(grant.grantId, { actor: operator }).ok).toBe(true);
  });

  it('renew extends an active grant but never past the absolute lifetime', () => {
    const { grant } = adminGrant({ ttlMs: MAX_CAPABILITY_TTL_MS });
    let last;
    for (let i = 0; i < 10; i += 1) {
      advance(MAX_CAPABILITY_TTL_MS - 1000);
      last = service.renew(grant.grantId, { actor: admin, ttlMs: MAX_CAPABILITY_TTL_MS });
      expect(last.ok).toBe(true);
      expect(last.grant.expiresAt).toBeLessThanOrEqual(T0 + MAX_GRANT_LIFETIME_MS);
      if (last.capped) break;
    }
    expect(last.capped).toBe(true);
    expect(last.grant.expiresAt).toBe(T0 + MAX_GRANT_LIFETIME_MS);
    const beyond = service.renew(grant.grantId, { actor: admin });
    expect(beyond.ok).toBe(false);
    expect(beyond.code).toBe(GRANT_ERROR_CODES.LIFETIME_EXCEEDED);
    advance(MAX_GRANT_LIFETIME_MS);
    expect(service.get(grant.grantId).status).toBe(GRANT_STATUS.EXPIRED);
  });

  it('cannot renew an expired grant', () => {
    const { grant } = adminGrant({ ttlMs: 60_000 });
    advance(60_001);
    const res = service.renew(grant.grantId, { actor: admin });
    expect(res.ok).toBe(false);
    expect(res.code).toBe(GRANT_ERROR_CODES.EXPIRED);
  });

  it('sweep marks expired grants and prunes terminal grants after retention', () => {
    const { grant } = adminGrant({ ttlMs: 60_000 });
    advance(60_000);
    expect(service.sweep().expired).toBe(1);
    expect(service.get(grant.grantId)).not.toBeNull();
    advance(24 * 60 * 60 * 1000);
    expect(service.sweep().pruned).toBe(1);
    expect(service.get(grant.grantId)).toBeNull();
  });
});

describe('failure and rollback paths', () => {
  it('releases the reservation when the guarded action throws so it can be retried', async () => {
    const { grant } = adminGrant();
    await expect(
      service.withGrant(grant.grantId, { actor: operator }, async () => {
        throw new Error('ledger unavailable');
      }),
    ).rejects.toThrow('ledger unavailable');

    const after = service.get(grant.grantId);
    expect(after.usesCommitted).toBe(0);
    expect(after.usesPending).toBe(0);
    expect(after.status).toBe(GRANT_STATUS.ACTIVE);
    expect(events.some((e) => e.type === 'capability_grant.use_released')).toBe(true);

    const retry = await service.withGrant(grant.grantId, { actor: operator }, async () => 'done');
    expect(retry.ok).toBe(true);
    expect(retry.result).toBe('done');
  });

  it('treats a lapsed reservation lease as consumed (fail closed)', () => {
    const { grant } = adminGrant({ maxUses: 2 });
    const r = service.beginUse(grant.grantId, { actor: operator });
    advance(DEFAULT_USE_LEASE_MS);
    const view = service.get(grant.grantId);
    expect(view.usesCommitted).toBe(1);
    expect(view.usesPending).toBe(0);
    expect(service.commitUse(grant.grantId, r.useId).code).toBe(GRANT_ERROR_CODES.USE_NOT_FOUND);
    expect(events.some((e) => e.type === 'capability_grant.use_lease_expired')).toBe(true);
  });

  it('rejects double commit and commit after release', () => {
    const { grant } = adminGrant({ maxUses: 2 });
    const a = service.beginUse(grant.grantId, { actor: operator });
    expect(service.commitUse(grant.grantId, a.useId).ok).toBe(true);
    expect(service.commitUse(grant.grantId, a.useId).code).toBe(GRANT_ERROR_CODES.USE_NOT_FOUND);

    const b = service.beginUse(grant.grantId, { actor: operator });
    expect(service.releaseUse(grant.grantId, b.useId).ok).toBe(true);
    expect(service.commitUse(grant.grantId, b.useId).code).toBe(GRANT_ERROR_CODES.USE_NOT_FOUND);
  });

  it('records a commit that lands after revocation, since the action already ran', () => {
    const { grant } = adminGrant({ maxUses: 2 });
    const r = service.beginUse(grant.grantId, { actor: operator });
    service.revoke(grant.grantId, { actor: admin });
    const committed = service.commitUse(grant.grantId, r.useId);
    expect(committed.ok).toBe(true);
    expect(committed.grant.usesCommitted).toBe(1);
    expect(committed.grant.status).toBe(GRANT_STATUS.REVOKED);
  });

  it('returns NOT_FOUND for unknown grants', () => {
    expect(service.beginUse('missing', { actor: operator }).code).toBe(GRANT_ERROR_CODES.NOT_FOUND);
    expect(service.check(undefined, { actor: operator }).code).toBe(GRANT_ERROR_CODES.NOT_FOUND);
    expect(service.revoke('missing', { actor: admin }).code).toBe(GRANT_ERROR_CODES.NOT_FOUND);
  });

  it('validates grant input', () => {
    expect(adminGrant({ action: 'unknown:action' }).code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
    expect(adminGrant({ target: '' }).code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
    expect(adminGrant({ maxUses: 0 }).code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
    expect(adminGrant({ maxUses: MAX_USES_LIMIT + 1 }).code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
    expect(adminGrant({ maxUses: 1.5 }).code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
    expect(adminGrant({ ttlMs: -5 }).code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
    expect(adminGrant({ constraints: null }).code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
    expect(adminGrant({ constraints: [] }).code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
  });

  it('a throwing audit sink never breaks authorization', () => {
    const svc = createCapabilityGrantService({
      now: () => clock.t,
      onAudit: () => {
        throw new Error('sink down');
      },
    });
    const res = svc.grant({ grantor: admin, granteeId: operator.id, action: SENSITIVE_ACTIONS.REFUND_INITIATE, target: 'p' });
    expect(res.ok).toBe(true);
  });

  it('caps active grants per grantee', () => {
    const svc = createCapabilityGrantService({ now: () => clock.t, maxActiveGrantsPerGrantee: 2 });
    const g = (target) =>
      svc.grant({ grantor: admin, granteeId: operator.id, action: SENSITIVE_ACTIONS.REFUND_INITIATE, target });
    expect(g('a').ok).toBe(true);
    expect(g('b').ok).toBe(true);
    const third = g('c');
    expect(third.code).toBe(GRANT_ERROR_CODES.CAPACITY_EXCEEDED);
    expect(third.status).toBe(429);
  });
});

describe('retry and idempotency paths', () => {
  it('replays grant issuance for the same idempotency key and parameters', () => {
    const first = adminGrant({ idempotencyKey: 'k1' });
    const second = adminGrant({ idempotencyKey: 'k1' });
    expect(second.ok).toBe(true);
    expect(second.replayed).toBe(true);
    expect(second.grant.grantId).toBe(first.grant.grantId);
  });

  it('rejects reuse of an idempotency key with different parameters', () => {
    adminGrant({ idempotencyKey: 'k1' });
    const conflict = adminGrant({ idempotencyKey: 'k1', target: 'purchase-2' });
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe(GRANT_ERROR_CODES.IDEMPOTENCY_CONFLICT);
    expect(conflict.status).toBe(409);
  });

  it('scopes idempotency keys per grantor', () => {
    const a = adminGrant({ idempotencyKey: 'shared' });
    const b = service.grant({
      grantor: admin2,
      granteeId: operator.id,
      action: SENSITIVE_ACTIONS.REFUND_INITIATE,
      target: 'purchase-1',
      idempotencyKey: 'shared',
    });
    expect(b.replayed).toBe(false);
    expect(b.grant.grantId).not.toBe(a.grant.grantId);
  });

  it('does not consume a second use when a committed operation is retried', async () => {
    const { grant } = adminGrant({ maxUses: 2 });
    let runs = 0;
    const run = () => service.withGrant(grant.grantId, { actor: operator, operationId: 'refund-42' }, async () => ++runs);
    const first = await run();
    const second = await run();
    expect(first.duplicate).toBe(false);
    expect(second.ok).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(runs).toBe(1);
    expect(service.get(grant.grantId).usesCommitted).toBe(1);
  });

  it('a committed operation retried after expiry is still reported as duplicate', async () => {
    const { grant } = adminGrant({ ttlMs: 60_000 });
    await service.withGrant(grant.grantId, { actor: operator, operationId: 'op' }, async () => 1);
    advance(120_000);
    const retry = service.beginUse(grant.grantId, { actor: operator, operationId: 'op' });
    expect(retry.ok).toBe(true);
    expect(retry.duplicate).toBe(true);
  });

  it('rejects a concurrent duplicate while the first attempt is in flight', () => {
    const { grant } = adminGrant({ maxUses: 2 });
    const first = service.beginUse(grant.grantId, { actor: operator, operationId: 'op' });
    const concurrent = service.beginUse(grant.grantId, { actor: operator, operationId: 'op' });
    expect(first.ok).toBe(true);
    expect(concurrent.code).toBe(GRANT_ERROR_CODES.OPERATION_IN_PROGRESS);
    expect(concurrent.retryable).toBe(true);
  });

  it('a released operation may be retried with the same operationId', () => {
    const { grant } = adminGrant();
    const first = service.beginUse(grant.grantId, { actor: operator, operationId: 'op' });
    service.releaseUse(grant.grantId, first.useId);
    const retry = service.beginUse(grant.grantId, { actor: operator, operationId: 'op' });
    expect(retry.ok).toBe(true);
    expect(retry.duplicate).toBe(false);
  });

  it('reservations hold capacity so parallel callers cannot overspend a grant', () => {
    const { grant } = adminGrant({ maxUses: 2 });
    const results = Array.from({ length: 5 }, () => service.beginUse(grant.grantId, { actor: operator }));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(results.filter((r) => r.code === GRANT_ERROR_CODES.OPERATION_IN_PROGRESS)).toHaveLength(3);
  });
});

describe('authorization paths', () => {
  it('requires an authenticated grantor', () => {
    const res = service.grant({ grantor: null, action: SENSITIVE_ACTIONS.REFUND_INITIATE, target: 'x' });
    expect(res.code).toBe(GRANT_ERROR_CODES.UNAUTHENTICATED);
    expect(res.status).toBe(401);
  });

  it('non-admins cannot grant admin-only actions', () => {
    for (const action of [
      SENSITIVE_ACTIONS.PAYOUT_SETTLE,
      SENSITIVE_ACTIONS.QUARANTINE_OVERRIDE,
      SENSITIVE_ACTIONS.ROLE_ESCALATE,
      SENSITIVE_ACTIONS.MAINTAINER_CONFIRMATION,
    ]) {
      const res = service.grant({ grantor: creator(), action, target: 'x' });
      expect(res.code).toBe(GRANT_ERROR_CODES.FORBIDDEN);
    }
    expect(events.filter((e) => e.type === 'capability_grant.denied')).toHaveLength(4);
  });

  it('non-admins cannot grant to other actors', () => {
    const res = service.grant({
      grantor: creator(),
      granteeId: 'someone-else',
      action: SENSITIVE_ACTIONS.WALLET_UPDATE,
      target: 'wallet-1',
      resourceOwnerId: 'creator-1',
    });
    expect(res.code).toBe(GRANT_ERROR_CODES.FORBIDDEN);
  });

  it('non-admins may self-grant owner-scoped actions only for resources they own', () => {
    const own = service.grant({
      grantor: creator(),
      action: SENSITIVE_ACTIONS.MATERIAL_DELETE,
      target: 'material-1',
      resourceOwnerId: 'creator-1',
    });
    expect(own.ok).toBe(true);
    expect(own.grant.granteeId).toBe('creator-1');

    const other = service.grant({
      grantor: creator(),
      action: SENSITIVE_ACTIONS.MATERIAL_DELETE,
      target: 'material-2',
      resourceOwnerId: 'creator-2',
    });
    expect(other.code).toBe(GRANT_ERROR_CODES.FORBIDDEN);

    const unknownOwner = service.grant({ grantor: creator(), action: SENSITIVE_ACTIONS.MATERIAL_DELETE, target: 'material-3' });
    expect(unknownOwner.code).toBe(GRANT_ERROR_CODES.FORBIDDEN);
  });

  it('only creators may self-grant payout requests', () => {
    expect(service.grant({ grantor: learner(), action: SENSITIVE_ACTIONS.PAYOUT_REQUEST, target: 'p' }).code).toBe(
      GRANT_ERROR_CODES.FORBIDDEN,
    );
    expect(service.grant({ grantor: creator(), action: SENSITIVE_ACTIONS.PAYOUT_REQUEST, target: 'p' }).ok).toBe(true);
  });

  it('non-admins need a recent step-up re-authentication', () => {
    const stale = { id: 'learner-1', role: 'learner', reauthenticatedAt: T0 - STEP_UP_WINDOW_MS - 1 };
    const res = service.grant({
      grantor: stale,
      action: SENSITIVE_ACTIONS.LEARNER_DATA_EXPORT,
      target: 'learner-1',
      resourceOwnerId: 'learner-1',
    });
    expect(res.code).toBe(GRANT_ERROR_CODES.STEP_UP_REQUIRED);
    expect(res.supportAction).toBe('reauthenticate');

    const missing = { id: 'learner-1', role: 'learner' };
    expect(
      service.grant({ grantor: missing, action: SENSITIVE_ACTIONS.ACCOUNT_DELETE, target: 'learner-1', resourceOwnerId: 'learner-1' })
        .code,
    ).toBe(GRANT_ERROR_CODES.STEP_UP_REQUIRED);

    const future = { id: 'learner-1', role: 'learner', reauthenticatedAt: T0 + 10 * 60 * 1000 };
    expect(
      service.grant({ grantor: future, action: SENSITIVE_ACTIONS.ACCOUNT_DELETE, target: 'learner-1', resourceOwnerId: 'learner-1' })
        .code,
    ).toBe(GRANT_ERROR_CODES.STEP_UP_REQUIRED);
  });

  it('non-admins cannot issue wildcard-target grants', () => {
    const res = service.grant({ grantor: creator(), action: SENSITIVE_ACTIONS.PAYOUT_REQUEST, target: '*' });
    expect(res.code).toBe(GRANT_ERROR_CODES.FORBIDDEN);
  });

  it('admins cannot self-grant separation-of-duties actions', () => {
    const self = service.grant({ grantor: admin, granteeId: admin.id, action: SENSITIVE_ACTIONS.ROLE_ESCALATE, target: 'u' });
    expect(self.code).toBe(GRANT_ERROR_CODES.FORBIDDEN);
    const other = service.grant({ grantor: admin, granteeId: admin2.id, action: SENSITIVE_ACTIONS.ROLE_ESCALATE, target: 'u' });
    expect(other.ok).toBe(true);
  });

  it('rejects use by a different actor, action, or target', () => {
    const { grant } = adminGrant();
    expect(service.beginUse(grant.grantId, { actor: admin2 }).code).toBe(GRANT_ERROR_CODES.SCOPE_MISMATCH);
    expect(service.beginUse(grant.grantId, { actor: operator, action: SENSITIVE_ACTIONS.PAYOUT_SETTLE }).code).toBe(
      GRANT_ERROR_CODES.SCOPE_MISMATCH,
    );
    expect(service.beginUse(grant.grantId, { actor: operator, target: 'purchase-2' }).code).toBe(
      GRANT_ERROR_CODES.SCOPE_MISMATCH,
    );
    expect(service.beginUse(grant.grantId, { actor: null }).code).toBe(GRANT_ERROR_CODES.UNAUTHENTICATED);
    expect(service.get(grant.grantId).usesCommitted).toBe(0);
    expect(events.filter((e) => e.type === 'capability_grant.use_denied').length).toBeGreaterThanOrEqual(3);
  });

  it('a wildcard admin grant covers any target', () => {
    const { grant } = adminGrant({ target: '*' });
    expect(service.beginUse(grant.grantId, { actor: operator, target: 'anything' }).ok).toBe(true);
  });

  it('enforces amount, currency and exact-match constraints', () => {
    const { grant } = adminGrant({ constraints: { maxAmount: 100, currency: 'usdc', region: 'eu' }, maxUses: 5 });
    const use = (constraints) => service.beginUse(grant.grantId, { actor: operator, constraints });
    expect(use({ amount: 101 }).code).toBe(GRANT_ERROR_CODES.CONSTRAINT_VIOLATION);
    expect(use({ amount: -1 }).code).toBe(GRANT_ERROR_CODES.CONSTRAINT_VIOLATION);
    expect(use({ amount: 'NaN' }).code).toBe(GRANT_ERROR_CODES.CONSTRAINT_VIOLATION);
    expect(use({ currency: 'XLM' }).code).toBe(GRANT_ERROR_CODES.CONSTRAINT_VIOLATION);
    expect(use({ region: 'us' }).code).toBe(GRANT_ERROR_CODES.CONSTRAINT_VIOLATION);
    expect(use({ amount: 100, currency: 'USDC', region: 'eu' }).ok).toBe(true);
  });

  it('revocation is limited to grantor, grantee or admin and is idempotent', () => {
    const { grant } = adminGrant();
    const outsider = { id: 'stranger', role: 'creator' };
    expect(service.revoke(grant.grantId, { actor: outsider }).code).toBe(GRANT_ERROR_CODES.FORBIDDEN);

    const first = service.revoke(grant.grantId, { actor: operator, reason: 'done early' });
    expect(first.ok).toBe(true);
    expect(first.grant.revokedBy).toBe(operator.id);
    const second = service.revoke(grant.grantId, { actor: admin });
    expect(second.alreadyRevoked).toBe(true);

    const use = service.beginUse(grant.grantId, { actor: operator });
    expect(use.code).toBe(GRANT_ERROR_CODES.REVOKED);
  });

  it('revokeAllForGrantee revokes only that grantee’s active grants', () => {
    adminGrant({ target: 'a' });
    adminGrant({ target: 'b' });
    const exhausted = adminGrant({ target: 'c' }).grant;
    const r = service.beginUse(exhausted.grantId, { actor: operator });
    service.commitUse(exhausted.grantId, r.useId);
    service.grant({ grantor: admin, granteeId: 'other', action: SENSITIVE_ACTIONS.REFUND_INITIATE, target: 'x' });

    const res = service.revokeAllForGrantee(operator.id, { reason: 'session_revoked' });
    expect(res.revokedCount).toBe(2);
    expect(service.listForGrantee(operator.id)).toHaveLength(0);
    expect(service.listForGrantee('other')).toHaveLength(1);
    expect(service.get(exhausted.grantId).status).toBe(GRANT_STATUS.EXHAUSTED);
    expect(service.revokeAllForGrantee('').code).toBe(GRANT_ERROR_CODES.INVALID_INPUT);
  });

  it('only the grantor or an admin can renew, and non-admins need step-up', () => {
    const own = service.grant({
      grantor: creator(),
      action: SENSITIVE_ACTIONS.WALLET_UPDATE,
      target: 'wallet-1',
      resourceOwnerId: 'creator-1',
    }).grant;
    expect(service.renew(own.grantId, { actor: { id: 'x', role: 'creator' } }).code).toBe(GRANT_ERROR_CODES.FORBIDDEN);
    expect(service.renew(own.grantId, { actor: null }).code).toBe(GRANT_ERROR_CODES.UNAUTHENTICATED);

    advance(STEP_UP_WINDOW_MS - 1000);
    const staleCreator = { id: 'creator-1', role: 'creator', reauthenticatedAt: T0 - 2000 };
    expect(service.renew(own.grantId, { actor: staleCreator }).code).toBe(GRANT_ERROR_CODES.STEP_UP_REQUIRED);
    expect(service.renew(own.grantId, { actor: creator() }).ok).toBe(true);
    expect(service.renew(own.grantId, { actor: admin }).ok).toBe(true);
  });

  it('audit events never include constraint values', () => {
    adminGrant({ constraints: { maxAmount: 999, secretNote: 'do-not-log' } });
    expect(JSON.stringify(events)).not.toContain('do-not-log');
    expect(JSON.stringify(events)).not.toContain('999');
  });
});

describe('formatCapabilityGrantError', () => {
  it('produces the shared capability error envelope', () => {
    const body = formatCapabilityGrantError(
      { code: GRANT_ERROR_CODES.EXPIRED, error: 'gone', status: 401, retryable: true, supportAction: 'request_new_grant' },
      '2026-01-01T00:00:00.000Z',
    );
    expect(body).toEqual({
      error: {
        code: GRANT_ERROR_CODES.EXPIRED,
        message: 'gone',
        retryable: true,
        supportAction: 'request_new_grant',
        status: 401,
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    });
  });

  it('defaults to a non-retryable 403', () => {
    expect(formatCapabilityGrantError(undefined, 't').error).toMatchObject({ status: 403, retryable: false });
  });
});
