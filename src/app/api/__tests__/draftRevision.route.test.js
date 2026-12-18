// @vitest-environment node
//
// #1275: conflict-aware multi-tab draft saving for /api/creator/materials/draft.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { state } = vi.hoisted(() => ({ state: { auth: null, rows: [], failNextUpdate: null } }));

function matches(row, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some((clause) => matches(row, clause));
    if (expected && typeof expected === 'object' && '$exists' in expected) return (key in row) === expected.$exists;
    return row[key] === expected;
  });
}

function draftsCollection() {
  return {
    createIndex: async () => 'userRef_draftId_unique',
    findOne: async (filter) => structuredClone(state.rows.find((row) => matches(row, filter)) ?? null),
    deleteOne: async (filter) => {
      const index = state.rows.findIndex((row) => matches(row, filter));
      if (index !== -1) state.rows.splice(index, 1);
      return { deletedCount: index === -1 ? 0 : 1 };
    },
    updateOne: async (filter, update, options = {}) => {
      if (state.failNextUpdate) {
        const error = state.failNextUpdate;
        state.failNextUpdate = null;
        throw error;
      }
      const row = state.rows.find((candidate) => matches(candidate, filter));
      if (row) {
        Object.assign(row, structuredClone(update.$set || {}));
        for (const [key, by] of Object.entries(update.$inc || {})) row[key] = (row[key] ?? 0) + by;
        return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
      }
      if (!options.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      const doc = { ...structuredClone(update.$set || {}), ...structuredClone(update.$setOnInsert || {}) };
      for (const [key, by] of Object.entries(update.$inc || {})) doc[key] = by;
      // Unique (userRef, draftId) index.
      if (state.rows.some((r) => r.userRef === doc.userRef && r.draftId === doc.draftId)) {
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      }
      state.rows.push(doc);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    },
  };
}

vi.mock('@/lib/mongodb', () => ({
  getDb: vi.fn(async () => ({ collection: () => draftsCollection() })),
}));
vi.mock('@/lib/api/auth', () => ({
  requirePermission: vi.fn(async () => state.auth),
}));

import { DELETE, GET, PUT } from '../creator/materials/draft/route';

const creator = (id) => ({ ok: true, user: { _id: id, walletAddress: `G${id}` } });
const put = (body) =>
  PUT(new Request('http://localhost/api/creator/materials/draft', { method: 'PUT', body: JSON.stringify(body) }));
const get = (draftId) => GET(new Request(`http://localhost/api/creator/materials/draft?draftId=${draftId}`));

beforeEach(() => {
  state.rows = [];
  state.auth = creator('user-a');
  state.failNextUpdate = null;
});

describe('draft revisions (#1275) — normal path', () => {
  it('a first save at baseRevision 0 creates revision 1 and GET returns it', async () => {
    const res = await put({ draftId: 'd1', value: { title: 'A' }, baseRevision: 0, tabId: 'tab-1' });
    expect(res.status).toBe(200);
    expect((await res.json()).revision).toBe(1);
    const draft = (await (await get('d1')).json()).draft;
    expect(draft).toMatchObject({ draftId: 'd1', value: { title: 'A' }, revision: 1 });
    expect(state.rows[0].lastTabId).toBe('tab-1');
  });

  it('sequential saves from one tab advance the revision', async () => {
    await put({ draftId: 'd1', value: { title: 'A' }, baseRevision: 0 });
    const res = await put({ draftId: 'd1', value: { title: 'B' }, baseRevision: 1 });
    expect((await res.json()).revision).toBe(2);
  });

  it('legacy clients without baseRevision keep last-writer-wins and still get a revision', async () => {
    expect((await (await put({ draftId: 'd1', value: { title: 'A' } })).json()).revision).toBe(1);
    expect((await (await put({ draftId: 'd1', value: { title: 'B' } })).json()).revision).toBe(2);
    expect(state.rows[0].value).toEqual({ title: 'B' });
  });

  it('a pre-#1275 draft without a revision reads as 0 and accepts baseRevision 0', async () => {
    state.rows.push({ userRef: 'user-a', draftId: 'old', value: { title: 'legacy' }, savedAt: new Date() });
    expect((await (await get('old')).json()).draft.revision).toBe(0);
    const res = await put({ draftId: 'old', value: { title: 'upgraded' }, baseRevision: 0 });
    expect(res.status).toBe(200);
    expect(state.rows[0]).toMatchObject({ value: { title: 'upgraded' }, revision: 1 });
  });
});

describe('draft revisions (#1275) — conflict path', () => {
  it('a stale save from a second tab is refused with the current copy', async () => {
    await put({ draftId: 'd1', value: { title: 'A' }, baseRevision: 0 });
    // Both tabs now hold revision 1.
    expect((await put({ draftId: 'd1', value: { title: 'from tab 1' }, baseRevision: 1 })).status).toBe(200);
    const res = await put({ draftId: 'd1', value: { title: 'from tab 2' }, baseRevision: 1 });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('DRAFT_REVISION_CONFLICT');
    expect(body.current).toMatchObject({ value: { title: 'from tab 1' }, revision: 2 });
    expect(state.rows[0].value).toEqual({ title: 'from tab 1' }); // not clobbered
  });

  it('two tabs both creating the draft: the second gets a conflict, not a silent overwrite', async () => {
    await put({ draftId: 'd1', value: { title: 'tab 1' }, baseRevision: 0 });
    const res = await put({ draftId: 'd1', value: { title: 'tab 2' }, baseRevision: 0 });
    expect(res.status).toBe(409);
    expect((await res.json()).current.revision).toBe(1);
  });

  it('saving onto a draft discarded elsewhere returns 409 with current: null', async () => {
    await put({ draftId: 'd1', value: { title: 'A' }, baseRevision: 0 });
    await DELETE(new Request('http://localhost/api/creator/materials/draft?draftId=d1', { method: 'DELETE' }));
    const res = await put({ draftId: 'd1', value: { title: 'late' }, baseRevision: 1 });
    expect(res.status).toBe(409);
    expect((await res.json()).current).toBeNull();
  });
});

describe('draft revisions (#1275) — retry and failure paths', () => {
  it('retrying a save whose response was lost succeeds instead of conflicting', async () => {
    await put({ draftId: 'd1', value: { title: 'A' }, baseRevision: 0 });
    await put({ draftId: 'd1', value: { title: 'B', step: 2 }, baseRevision: 1 });
    // Same payload, same (now stale) base revision, key order differs.
    const res = await put({ draftId: 'd1', value: { step: 2, title: 'B' }, baseRevision: 1 });
    expect(res.status).toBe(200);
    expect((await res.json()).revision).toBe(2);
  });

  it('rejects malformed baseRevision values', async () => {
    for (const baseRevision of [-1, 1.5, '2', true]) {
      expect((await put({ draftId: 'd1', value: {}, baseRevision })).status).toBe(400);
    }
  });

  it('ignores an oversized tabId rather than storing it', async () => {
    await put({ draftId: 'd1', value: { a: 1 }, baseRevision: 0, tabId: 'x'.repeat(65) });
    expect(state.rows[0].lastTabId).toBeNull();
  });

  it('a database error is a 500, not a false conflict', async () => {
    state.failNextUpdate = Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
    expect((await put({ draftId: 'd1', value: { a: 1 }, baseRevision: 0 })).status).toBe(500);
  });
});

describe('draft revisions (#1275) — authorization path', () => {
  it('callers without creator:manage cannot read or write drafts', async () => {
    state.auth = { ok: false, status: 403 };
    expect((await put({ draftId: 'd1', value: {}, baseRevision: 0 })).status).toBe(403);
    expect((await get('d1')).status).toBe(403);
  });

  it("revisions are scoped per creator: another creator's draft never conflicts or leaks", async () => {
    await put({ draftId: 'shared-id', value: { title: 'A private' }, baseRevision: 0 });
    state.auth = creator('user-b');
    const res = await put({ draftId: 'shared-id', value: { title: 'B' }, baseRevision: 0 });
    expect(res.status).toBe(200);
    expect((await res.json()).revision).toBe(1);
    expect((await (await get('shared-id')).json()).draft.value).toEqual({ title: 'B' });
  });
});
