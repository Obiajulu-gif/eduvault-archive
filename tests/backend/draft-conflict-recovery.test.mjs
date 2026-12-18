import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  DRAFT_STORAGE_PREFIX,
  MERGE_STATUS,
  RESOLUTION,
  draftSavedMessage,
  draftValuesEqual,
  isNewerRemoteSave,
  mergeDraftValues,
  parseBaseRevision,
  planDraftRestore,
  readDraftSnapshot,
  resolveDraftConflict,
  writeDraftSnapshot,
} from '../../src/lib/drafts/draftConflictRecovery.js';

function memoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    store,
  };
}

const base = { title: 'Algebra', description: 'Intro', price: 5, currentStep: 1 };

describe('mergeDraftValues (#1275)', () => {
  test('identical values are unchanged', () => {
    const result = mergeDraftValues({ base, local: { ...base }, remote: { ...base } });
    assert.equal(result.status, MERGE_STATUS.UNCHANGED);
    assert.deepEqual(result.conflicts, []);
  });

  test('edits to different fields in two tabs merge without loss', () => {
    const local = { ...base, title: 'Algebra I' };
    const remote = { ...base, price: 7 };
    const result = mergeDraftValues({ base, local, remote });
    assert.equal(result.status, MERGE_STATUS.MERGED);
    assert.deepEqual(result.value, { ...base, title: 'Algebra I', price: 7 });
  });

  test('the same field changed differently is a conflict that keeps the local value meanwhile', () => {
    const local = { ...base, title: 'Local title', currentStep: 2 };
    const remote = { ...base, title: 'Remote title', price: 9 };
    const result = mergeDraftValues({ base, local, remote });
    assert.equal(result.status, MERGE_STATUS.CONFLICT);
    assert.deepEqual(result.conflicts, [{ field: 'title', base: 'Algebra', local: 'Local title', remote: 'Remote title' }]);
    assert.deepEqual(result.value, { ...base, title: 'Local title', currentStep: 2, price: 9 });
  });

  test('the same change made in both tabs is not a conflict', () => {
    const result = mergeDraftValues({ base, local: { ...base, title: 'Same' }, remote: { ...base, title: 'Same' } });
    assert.equal(result.status, MERGE_STATUS.UNCHANGED);
  });

  test('a field removed on one side and untouched on the other is removed', () => {
    const remote = { ...base };
    delete remote.description;
    const result = mergeDraftValues({ base, local: { ...base }, remote });
    assert.equal('description' in result.value, false);
    assert.equal(result.status, MERGE_STATUS.MERGED);
  });

  test('nested values compare structurally and key order does not matter', () => {
    const b = { tags: { a: 1, b: 2 } };
    const result = mergeDraftValues({ base: b, local: { tags: { b: 2, a: 1 } }, remote: { tags: { a: 1, b: 3 } } });
    assert.equal(result.status, MERGE_STATUS.MERGED);
    assert.deepEqual(result.value, { tags: { a: 1, b: 3 } });
    assert.ok(draftValuesEqual({ x: 1, y: [1, { z: 2 }] }, { y: [1, { z: 2 }], x: 1 }));
  });

  test('without a known base every differing field is a conflict (nothing silently dropped)', () => {
    const result = mergeDraftValues({ base: null, local: { title: 'A', price: 1 }, remote: { title: 'B', price: 1 } });
    assert.equal(result.status, MERGE_STATUS.CONFLICT);
    assert.deepEqual(result.conflicts.map((c) => c.field), ['title']);
  });

  test('non-object inputs are treated as empty drafts', () => {
    const result = mergeDraftValues({ base: null, local: null, remote: ['x'] });
    assert.equal(result.status, MERGE_STATUS.UNCHANGED);
    assert.deepEqual(result.value, {});
  });
});

describe('resolveDraftConflict (#1275)', () => {
  const merge = mergeDraftValues({
    base,
    local: { ...base, title: 'L', description: 'L desc' },
    remote: { ...base, title: 'R', description: 'R desc', price: 9 },
  });

  test('keep local / use remote apply to every conflicting field', () => {
    assert.deepEqual(resolveDraftConflict(merge, RESOLUTION.KEEP_LOCAL), { ...base, title: 'L', description: 'L desc', price: 9 });
    assert.deepEqual(resolveDraftConflict(merge, RESOLUTION.USE_REMOTE), { ...base, title: 'R', description: 'R desc', price: 9 });
  });

  test('per-field choices are honoured and unlisted fields keep the local value', () => {
    assert.deepEqual(resolveDraftConflict(merge, { title: 'remote' }), { ...base, title: 'R', description: 'L desc', price: 9 });
  });

  test('choosing a side that deleted the field deletes it', () => {
    const remote = { ...base, title: 'R' };
    delete remote.description;
    const m = mergeDraftValues({ base, local: { ...base, description: 'edited' }, remote });
    assert.equal(m.status, MERGE_STATUS.CONFLICT);
    assert.equal('description' in resolveDraftConflict(m, RESOLUTION.USE_REMOTE), false);
  });
});

describe('planDraftRestore (#1275) — crash / reopen recovery', () => {
  test('nothing saved anywhere', () => {
    assert.equal(planDraftRestore({}).source, 'none');
  });

  test('server only: adopt it', () => {
    const plan = planDraftRestore({ server: { value: base, revision: 3 } });
    assert.deepEqual(plan, { source: 'server', value: base, revision: 3, baseValue: base, pendingSave: false, conflict: null });
  });

  test('local only (server unreachable or never saved): keep local edits and re-save them', () => {
    const plan = planDraftRestore({ snapshot: { value: { ...base, title: 'x' }, baseValue: base, revision: 1 } });
    assert.equal(plan.source, 'local');
    assert.equal(plan.pendingSave, true);
  });

  test('unsaved local edits on the current revision are resumed', () => {
    const plan = planDraftRestore({
      snapshot: { value: { ...base, title: 'unsaved' }, baseValue: base, revision: 2 },
      server: { value: base, revision: 2 },
    });
    assert.equal(plan.source, 'local');
    assert.equal(plan.value.title, 'unsaved');
    assert.equal(plan.revision, 2);
    assert.equal(plan.pendingSave, true);
  });

  test('a clean local copy is replaced by newer work from another tab', () => {
    const newer = { ...base, price: 12 };
    const plan = planDraftRestore({ snapshot: { value: base, baseValue: base, revision: 1 }, server: { value: newer, revision: 4 } });
    assert.equal(plan.source, 'server');
    assert.deepEqual(plan.value, newer);
  });

  test('unsaved edits from a crashed tab are merged onto newer server work', () => {
    const plan = planDraftRestore({
      snapshot: { value: { ...base, title: 'crashed tab edit' }, baseValue: base, revision: 1 },
      server: { value: { ...base, price: 12 }, revision: 2 },
    });
    assert.equal(plan.source, 'merged');
    assert.deepEqual(plan.value, { ...base, title: 'crashed tab edit', price: 12 });
    assert.equal(plan.revision, 2);
    assert.equal(plan.pendingSave, true);
    assert.equal(plan.conflict, null);
  });

  test('overlapping crashed-tab edits surface as a conflict instead of overwriting', () => {
    const plan = planDraftRestore({
      snapshot: { value: { ...base, title: 'mine' }, baseValue: base, revision: 1 },
      server: { value: { ...base, title: 'theirs' }, revision: 2 },
    });
    assert.equal(plan.source, 'merged');
    assert.deepEqual(plan.conflict.conflicts.map((c) => c.field), ['title']);
    assert.deepEqual(plan.conflict.remote, { ...base, title: 'theirs' });
  });
});

describe('local snapshots (#1275)', () => {
  test('round-trip through storage', () => {
    const storage = memoryStorage();
    assert.ok(writeDraftSnapshot(storage, 'd1', { value: { a: 1 }, baseValue: { a: 0 }, revision: 3, tabId: 't1', savedAt: 'now' }));
    assert.deepEqual(readDraftSnapshot(storage, 'd1'), { value: { a: 1 }, baseValue: { a: 0 }, revision: 3, savedAt: 'now', tabId: 't1' });
  });

  test('legacy #340 snapshots are treated as unsaved edits against an unknown base', () => {
    const storage = memoryStorage({ [`${DRAFT_STORAGE_PREFIX}d1`]: JSON.stringify({ value: { a: 1 }, savedAt: 'then' }) });
    const snapshot = readDraftSnapshot(storage, 'd1');
    assert.equal(snapshot.baseValue, null);
    assert.equal(snapshot.revision, 0);
    const plan = planDraftRestore({ snapshot, server: { value: { a: 1 }, revision: 0 } });
    assert.equal(plan.source, 'local', 'legacy behaviour: local copy preferred');
  });

  test('corrupt or missing entries read as null; storage failures do not throw', () => {
    const storage = memoryStorage({ [`${DRAFT_STORAGE_PREFIX}bad`]: '{not json', [`${DRAFT_STORAGE_PREFIX}empty`]: '{"value":null}' });
    assert.equal(readDraftSnapshot(storage, 'bad'), null);
    assert.equal(readDraftSnapshot(storage, 'empty'), null);
    assert.equal(readDraftSnapshot(storage, 'missing'), null);
    assert.equal(readDraftSnapshot(null, 'x'), null);
    const full = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } };
    assert.equal(writeDraftSnapshot(full, 'd', { value: {} }), false);
  });
});

describe('revisions and cross-tab messages (#1275)', () => {
  test('parseBaseRevision distinguishes legacy, valid and invalid values', () => {
    assert.equal(parseBaseRevision(undefined), undefined);
    assert.equal(parseBaseRevision(null), undefined);
    assert.equal(parseBaseRevision(0), 0);
    assert.equal(parseBaseRevision(7), 7);
    for (const bad of [-1, 1.5, '3', NaN, {}]) assert.equal(parseBaseRevision(bad), null);
  });

  test('only newer saves of the same draft from another tab are acted on', () => {
    const message = draftSavedMessage({ draftId: 'd', tabId: 'other', revision: 5, value: { a: 1 }, savedAt: 'now' });
    const self = { draftId: 'd', tabId: 'me', revision: 4 };
    assert.equal(isNewerRemoteSave(message, self), true);
    assert.equal(isNewerRemoteSave(message, { ...self, revision: 5 }), false, 'not newer');
    assert.equal(isNewerRemoteSave(message, { ...self, tabId: 'other' }), false, 'own echo');
    assert.equal(isNewerRemoteSave(message, { ...self, draftId: 'x' }), false, 'other draft');
    assert.equal(isNewerRemoteSave({ ...message, value: null }, self), false, 'malformed');
    assert.equal(isNewerRemoteSave(null, self), false);
  });
});
