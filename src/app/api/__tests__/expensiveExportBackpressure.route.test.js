// @vitest-environment node
//
// #1233 / #1276: expensive export routes run behind a bounded backpressure gate,
// and the support evidence export route enforces owner/admin scoping.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { state } = vi.hoisted(() => ({ state: { auth: null, db: null, exportImpl: null } }));

vi.mock('@/lib/api/auth', () => ({
  requireActiveUser: vi.fn(async () => state.auth),
}));
vi.mock('@/lib/api/hardening', () => ({
  withApiHardening: vi.fn((req, options, handler) => handler()),
}));
vi.mock('@/lib/mongodb', () => ({
  getDb: vi.fn(async () => state.db),
}));
vi.mock('@/lib/featureFlags', () => ({
  isFeatureFlagEnabled: vi.fn(() => true),
  resolveFeatureFlag: vi.fn(async () => ({ enabled: true })),
}));
vi.mock('@/lib/learner-export/fieldAuthorization.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, exportWithPrivacyAuthorization: vi.fn((...args) => state.exportImpl(...args)) };
});

import { GET as supportExport } from '../support/cases/export/route';
import { GET as learnerExport } from '../learner-export/route';
import { getExpensiveOperationGate, resetExpensiveOperationGates } from '@/lib/queue/expensiveOperationGate';
import { appendCaseEvent, createCase } from '@/lib/backend/supportTimeline';
import { fakeDb } from '../../../../tests/fixtures/trustDb.mjs';

const KEY = 'k'.repeat(48);
const owner = { sub: 'learner-1', walletAddress: 'GLEARNER' };
const admin = { sub: 'admin-1', role: 'admin', walletAddress: 'GADMIN' };

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function seedCase() {
  const { id } = await createCase({ db: state.db, user: owner, summary: 'Download fails, contact me at me@example.com' });
  await appendCaseEvent({ db: state.db, user: admin, id, type: 'note', content: 'private triage', visibility: 'private' });
  return id;
}

const supportRequest = (id) => new Request(`http://localhost/api/support/cases/export?id=${encodeURIComponent(id)}`);

beforeEach(() => {
  resetExpensiveOperationGates();
  state.db = fakeDb();
  state.auth = { ok: true, user: owner };
  state.exportImpl = async () => ({ ok: true, items: [] });
  process.env.SUPPORT_EVIDENCE_BUNDLE_KEY = KEY;
});

afterEach(() => {
  resetExpensiveOperationGates();
  delete process.env.SUPPORT_EVIDENCE_BUNDLE_KEY;
});

describe('GET /api/support/cases/export (#1276)', () => {
  it('returns the owner a downloadable, no-store user-view export', async () => {
    const id = await seedCase();
    const res = await supportExport(supportRequest(id));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="support-evidence-${id}.json"`);
    const body = await res.json();
    expect(body.audience).toBe('user');
    expect(body.bundle.entries).toHaveLength(1);
    const text = JSON.stringify(body);
    expect(text).not.toContain('me@example.com');
    expect(text).not.toContain('private triage');
  });

  it('gives an admin the maintainer view', async () => {
    const id = await seedCase();
    state.auth = { ok: true, user: admin };
    const body = await (await supportExport(supportRequest(id))).json();
    expect(body.audience).toBe('maintainer');
    expect(body.bundle.entries).toHaveLength(2);
  });

  it('rejects unauthenticated callers and hides other learners\' cases', async () => {
    const id = await seedCase();
    state.auth = { ok: false, status: 401 };
    expect((await supportExport(supportRequest(id))).status).toBe(401);
    state.auth = { ok: true, user: { sub: 'stranger' } };
    const res = await supportExport(supportRequest(id));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'NOT_FOUND' });
  });

  it('fails closed with 503 when the bundle key is not configured', async () => {
    const id = await seedCase();
    delete process.env.SUPPORT_EVIDENCE_BUNDLE_KEY;
    const res = await supportExport(supportRequest(id));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'EVIDENCE_EXPORT_UNCONFIGURED' });
  });

  it('answers 429 with Retry-After while the caller already holds an export slot', async () => {
    const id = await seedCase();
    const gate = getExpensiveOperationGate('support-evidence-export', { maxConcurrent: 2, maxQueued: 8, maxPerPrincipal: 1 });
    const hold = deferred();
    const running = gate.run({ principal: 'learner-1', task: () => hold.promise });
    const res = await supportExport(supportRequest(id));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await res.json()).error.code).toBe('EXPENSIVE_OPERATION_PRINCIPAL_LIMIT');
    hold.resolve();
    await running;
    // Retrying once the slot is free succeeds.
    expect((await supportExport(supportRequest(id))).status).toBe(200);
  });
});

describe('GET /api/learner-export backpressure (#1233)', () => {
  const learnerRequest = () => new Request('http://localhost/api/learner-export');

  it('runs the export through the gate when capacity is available', async () => {
    state.exportImpl = async () => ({ exported: true });
    const res = await learnerExport(learnerRequest());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exported: true });
    expect(getExpensiveOperationGate('learner-export').snapshot().completed).toBe(1);
  });

  it('sheds a burst with 429 + Retry-After instead of running every export at once', async () => {
    const holds = [];
    state.exportImpl = () => {
      const hold = deferred();
      holds.push(hold);
      return hold.promise.then(() => ({ exported: true }));
    };
    const gate = getExpensiveOperationGate('learner-export', { maxConcurrent: 1, maxQueued: 0, maxPerPrincipal: 1, queueTimeoutMs: 1_000 });
    const users = ['u1', 'u2'].map((sub) => ({ ok: true, user: { sub, _id: sub, walletAddress: `G${sub}` } }));

    state.auth = users[0];
    const first = learnerExport(learnerRequest());
    await vi.waitFor(() => expect(gate.snapshot().running).toBe(1));

    state.auth = users[1];
    const shed = await learnerExport(learnerRequest());
    expect(shed.status).toBe(429);
    expect(shed.headers.get('retry-after')).toMatch(/^\d+$/);
    const body = await shed.json();
    expect(body.error).toMatchObject({ code: 'EXPENSIVE_OPERATION_QUEUE_FULL', retryable: true, supportAction: 'retry_later' });

    holds[0].resolve();
    expect((await first).status).toBe(200);
  });

  it('a failing export frees its slot and maps to the existing 500 contract', async () => {
    state.exportImpl = async () => {
      throw new Error('db down');
    };
    const res = await learnerExport(learnerRequest());
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('EVT_ENTITLEMENT_004');
    expect(getExpensiveOperationGate('learner-export').snapshot().running).toBe(0);
  });
});
