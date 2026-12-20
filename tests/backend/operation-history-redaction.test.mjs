/**
 * User-visible operation history: value redaction and degradation (#1307).
 *
 * Uses an in-memory db double, so it needs no MongoDB. Visibility rules
 * (actor/subject/owner) are covered against a real ledger in
 * operation-history.test.mjs; here the double returns the rows it is given.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getOperationHistory } from '../../src/lib/operations/operationHistory.js';

const USER = { _id: 'u1', walletAddress: 'GALICE' };
const MATERIAL_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';

function row(sequence, action, result = {}, extra = {}) {
  return {
    _id: `r${sequence}`,
    sequence,
    action,
    actor: 'GALICE',
    target: { type: 'material', id: MATERIAL_ID },
    result,
    createdAt: new Date(Date.UTC(2026, 11, 20, 12, 0, sequence)),
    ...extra,
  };
}

function fakeDb({ ledger = [], titles = [{ _id: MATERIAL_ID, title: 'Algebra' }], failLedger = false, failMaterials = false } = {}) {
  const cursor = (rows, fail) => {
    let list = rows;
    return {
      sort: () => cursor(list.slice().sort((a, b) => b.sequence - a.sequence), fail),
      limit: (n) => cursor(list.slice(0, n), fail),
      toArray: async () => { if (fail) throw new Error('db down mongodb://u:p@10.0.0.5'); return list; },
    };
  };
  return {
    collection: (name) => ({
      find: (match = {}) => {
        if (name === 'audit_ledger') {
          const before = match.sequence?.$lt ?? Infinity;
          return cursor(ledger.filter((r) => r.sequence < before), failLedger);
        }
        if (name === 'materials') return cursor(titles, failMaterials);
        return cursor([], false);
      },
    }),
  };
}

const history = (db, query = {}) => getOperationHistory({ db, user: USER, query });

describe('detail value redaction', () => {
  it('shows primitive values of registered keys and drops everything else', async () => {
    const db = fakeDb({
      ledger: [
        row(1, 'purchase.committed', {
          status: 'committed',
          purchaseId: { toHexString: () => 'bbbbbbbbbbbbbbbbbbbbbbbb' },
          intentHash: 'abc',
          reason: 'maintainer note',
          diffReport: { secret: 1 },
        }),
        row(2, 'purchase.committed', { status: { nested: 'x' }, purchaseId: ['a'] }),
        row(3, 'purchase.committed', { status: null, purchaseId: Number.NaN }),
        row(4, 'purchase.committed', { status: true, purchaseId: 42 }),
      ],
    });

    const { events } = await history(db, { limit: 10 });
    const byId = Object.fromEntries(events.map((e) => [e.id, e.details]));

    assert.deepEqual(byId.r1, { status: 'committed', purchaseId: 'bbbbbbbbbbbbbbbbbbbbbbbb' });
    assert.deepEqual(byId.r2, {});
    assert.deepEqual(byId.r3, {});
    assert.deepEqual(byId.r4, { status: true, purchaseId: 42 });
    const json = JSON.stringify(events);
    assert.ok(!/intentHash|maintainer note|diffReport|secret/.test(json));
  });

  it('scrubs secrets inside string values and truncates long ones', async () => {
    const db = fakeDb({
      ledger: [
        row(1, 'purchase.committed', { status: 'failed at mongodb://admin:hunter2@db.internal:27017/x' }),
        row(2, 'purchase.committed', { status: 'x'.repeat(500) }),
      ],
    });
    const { events } = await history(db);
    const [long, scrubbed] = events;
    assert.equal(long.details.status.length, 128);
    assert.ok(!/hunter2|admin:/.test(scrubbed.details.status), scrubbed.details.status);
  });

  it('reports the actor only as "you" or "eduvault"', async () => {
    const db = fakeDb({ ledger: [row(1, 'purchase.committed', {}), row(2, 'purchase.committed', {}, { actor: 'maintainer-77' })] });
    const { events } = await history(db);
    assert.deepEqual(events.map((e) => e.performedBy), ['eduvault', 'you']);
    assert.ok(!JSON.stringify(events).includes('maintainer-77'));
  });
});

describe('failure paths', () => {
  it('still returns the page, without titles, when the material lookup fails', async () => {
    const { events } = await history(fakeDb({ ledger: [row(1, 'purchase.committed', { status: 'committed' })], failMaterials: true }));
    assert.deepEqual(events[0].resource, { type: 'material', id: MATERIAL_ID });
    assert.equal(events[0].details.status, 'committed');
  });

  it('marks a missing material unavailable, and a present one with its title', async () => {
    const present = await history(fakeDb({ ledger: [row(1, 'purchase.committed')] }));
    assert.deepEqual(present.events[0].resource, { type: 'material', id: MATERIAL_ID, title: 'Algebra', available: true });
    const gone = await history(fakeDb({ ledger: [row(1, 'purchase.committed')], titles: [] }));
    assert.deepEqual(gone.events[0].resource, { type: 'material', id: MATERIAL_ID, available: false });
  });

  it('fails closed on a ledger error instead of returning a partial page', async () => {
    await assert.rejects(history(fakeDb({ ledger: [row(1, 'purchase.committed')], failLedger: true })));
  });
});

describe('retry path', () => {
  it('returns the same page when a request is retried with the same cursor', async () => {
    const db = fakeDb({ ledger: Array.from({ length: 5 }, (_, i) => row(i + 1, 'purchase.committed', { status: 'committed' })) });
    const first = await history(db, { limit: 2 });
    assert.equal(first.hasMore, true);

    const a = await history(db, { limit: 2, cursor: first.nextCursor });
    const b = await history(db, { limit: 2, cursor: first.nextCursor });
    assert.deepEqual(a, b);
    assert.deepEqual(a.events.map((e) => e.id), ['r3', 'r2']);
  });

  it('rejects a cursor reused with different filters', async () => {
    const db = fakeDb({ ledger: Array.from({ length: 3 }, (_, i) => row(i + 1, 'purchase.committed')) });
    const { nextCursor } = await history(db, { limit: 1 });
    await assert.rejects(history(db, { limit: 1, cursor: nextCursor, category: 'purchase' }), { code: 'INVALID_HISTORY_QUERY' });
  });
});

describe('authorization path', () => {
  it('requires an authenticated identity', async () => {
    await assert.rejects(getOperationHistory({ db: fakeDb(), user: null }), { code: 'AUTH_REQUIRED', status: 401 });
    await assert.rejects(getOperationHistory({ db: fakeDb(), user: {} }), { code: 'AUTH_REQUIRED', status: 401 });
  });
});
