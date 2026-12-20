import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { verifyEvidenceBundle } from '../../src/lib/audit/evidenceBundle.js';
import {
  exportSupportEvidence,
  resolveSupportEvidenceKey,
  SUPPORT_EVIDENCE_AUDIENCE,
  SUPPORT_EVIDENCE_FORMAT,
} from '../../src/lib/backend/supportEvidenceExport.js';
import { appendCaseEvent, createCase } from '../../src/lib/backend/supportTimeline.js';
import { fakeDb } from '../fixtures/trustDb.mjs';

const KEY = 'k'.repeat(48);
const NOW = '2026-12-01T00:00:00.000Z';
const owner = { sub: 'learner-123' };
const admin = { sub: 'maintainer-9', role: 'admin' };
const WALLET = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
// Fake token (signature is the text "signature-value"), assembled at runtime so secret scanners don't flag the fixture.
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJsZWFybmVyIn0', 'c2lnbmF0dXJlLXZhbHVl'].join('.');

async function seedCase(db = fakeDb()) {
  const { id } = await createCase({ db, user: owner, summary: `Charged twice, my wallet is ${WALLET}` });
  await appendCaseEvent({ db, user: owner, id, type: 'note', content: 'Reach me at learner@example.com' });
  await appendCaseEvent({ db, user: admin, id, type: 'note', content: 'internal: suspect duplicate webhook', visibility: 'private' });
  await appendCaseEvent({ db, user: admin, id, type: 'evidence', content: `Pasted header Bearer ${JWT}`, visibility: 'user' });
  await appendCaseEvent({ db, user: admin, id, type: 'resolution', content: 'Duplicate refunded' });
  return { db, id };
}

const exportArgs = (db, id, user, extra = {}) => ({ db, id, user, bundleKey: KEY, now: NOW, sleep: async () => {}, ...extra });

describe('support evidence export (#1276) — normal path', () => {
  test('the case owner gets a verified user view without private notes', async () => {
    const { db, id } = await seedCase();
    const result = await exportSupportEvidence(exportArgs(db, id, owner));

    assert.equal(result.format, SUPPORT_EVIDENCE_FORMAT);
    assert.equal(result.audience, SUPPORT_EVIDENCE_AUDIENCE.USER);
    assert.deepEqual(result.case, { id, state: 'resolved', integrity: 'verified' });
    assert.equal(result.bundle.entries.length, 4, 'private note excluded');
    assert.deepEqual(verifyEvidenceBundle(result.bundle), { valid: true, errors: [] });

    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes('suspect duplicate webhook'), 'private note text never exported');
    assert.ok(!serialized.includes('[REDACTED:private-note]'), 'user view does not even reveal a private note existed');
  });

  test('user view renumbers events and drops timeline hashes so private notes leave no gap', async () => {
    const { db, id } = await seedCase();
    const record = await db.collection('support_cases').findOne({ _id: id });
    const result = await exportSupportEvidence(exportArgs(db, id, owner));
    const ids = result.bundle.entries.map((entry) => entry.eventId).sort();
    assert.deepEqual(ids, [1, 2, 3, 4].map((n) => `${id}:${n}`));
    const serialized = JSON.stringify(result);
    for (const event of record.events) assert.ok(!serialized.includes(event.hash), 'no stored timeline hash');
    for (const entry of result.bundle.entries) {
      assert.equal(entry.payload.sequence, undefined);
      assert.equal(entry.payload.timelineHash, undefined);
    }
  });

  test('an admin gets the maintainer view: every event, private text redacted, hashes kept', async () => {
    const { db, id } = await seedCase();
    const record = await db.collection('support_cases').findOne({ _id: id });
    const result = await exportSupportEvidence(exportArgs(db, id, admin));

    assert.equal(result.audience, SUPPORT_EVIDENCE_AUDIENCE.MAINTAINER);
    assert.equal(result.case.revision, record.revision);
    assert.equal(result.case.head, record.head);
    assert.equal(result.bundle.entries.length, record.events.length);
    const privateEntry = result.bundle.entries.find((entry) => entry.payload.visibility === 'private');
    assert.equal(privateEntry.payload.content, '[REDACTED:private-note]');
    assert.equal(privateEntry.payload.timelineHash, record.events[2].hash);
    assert.ok(!JSON.stringify(result).includes('suspect duplicate webhook'));
    assert.deepEqual(verifyEvidenceBundle(result.bundle), { valid: true, errors: [] });
  });

  test('identifiers, emails, wallets and tokens are pseudonymized or masked', async () => {
    const { db, id } = await seedCase();
    for (const user of [owner, admin]) {
      const result = await exportSupportEvidence(exportArgs(db, id, user));
      const entries = JSON.stringify(result.bundle.entries);
      assert.ok(!entries.includes('learner@example.com'));
      assert.ok(!entries.includes(WALLET));
      assert.ok(!entries.includes(JWT));
      assert.ok(!entries.includes('learner-123'), 'owner id pseudonymized in entries');
      assert.ok(!entries.includes('maintainer-9'), 'maintainer id pseudonymized in entries');
      assert.ok(entries.includes('[REDACTED:secret]'));
      assert.match(result.bundle.manifest.subject, /^pii:[0-9a-f]{16}$/);
      const accounts = new Set(result.bundle.entries.map((entry) => entry.payload.account));
      assert.equal(accounts.size, 2, 'owner and maintainer stay distinguishable within one bundle');
    }
  });

  test('exports are deterministic for the same key and time (safe to retry)', async () => {
    const { db, id } = await seedCase();
    const a = await exportSupportEvidence(exportArgs(db, id, admin));
    const b = await exportSupportEvidence(exportArgs(db, id, admin));
    assert.deepEqual(a, b);
  });
});

describe('support evidence export (#1276) — authorization path', () => {
  test('another learner gets the same 404 as an unknown case', async () => {
    const { db, id } = await seedCase();
    await assert.rejects(exportSupportEvidence(exportArgs(db, id, { sub: 'someone-else' })), (e) => e.code === 'NOT_FOUND' && e.status === 404);
    await assert.rejects(exportSupportEvidence(exportArgs(db, 'missing-case', owner)), (e) => e.code === 'NOT_FOUND' && e.status === 404);
  });

  test('a non-admin role string does not unlock the maintainer view', async () => {
    const { db, id } = await seedCase();
    const result = await exportSupportEvidence(exportArgs(db, id, { ...owner, role: 'support' }));
    assert.equal(result.audience, SUPPORT_EVIDENCE_AUDIENCE.USER);
  });

  test('missing identity or case id is rejected as invalid input', async () => {
    const { db, id } = await seedCase();
    await assert.rejects(exportSupportEvidence(exportArgs(db, id, {})), (e) => e.code === 'INVALID_INPUT');
    await assert.rejects(exportSupportEvidence(exportArgs(db, '', owner)), (e) => e.code === 'INVALID_INPUT');
    await assert.rejects(exportSupportEvidence(exportArgs(db, null, owner)), (e) => e.code === 'INVALID_INPUT');
  });
});

describe('support evidence export (#1276) — failure and retry paths', () => {
  test('a tampered timeline is refused instead of exported as evidence', async () => {
    const { db, id } = await seedCase();
    db.collection('support_cases').rows[0].events[1].content = 'edited after the fact';
    await assert.rejects(exportSupportEvidence(exportArgs(db, id, admin)), (e) => e.code === 'TIMELINE_INTEGRITY_FAILURE' && e.status === 409);
  });

  test('a missing or weak bundle key fails closed with 503', async () => {
    const { db, id } = await seedCase();
    await assert.rejects(exportSupportEvidence(exportArgs(db, id, owner, { bundleKey: 'short' })), (e) => e.code === 'EVIDENCE_EXPORT_UNCONFIGURED' && e.status === 503);
    assert.throws(() => resolveSupportEvidenceKey({}), (e) => e.code === 'EVIDENCE_EXPORT_UNCONFIGURED');
    assert.throws(() => resolveSupportEvidenceKey({ SUPPORT_EVIDENCE_BUNDLE_KEY: 'x'.repeat(31) }), (e) => e.code === 'EVIDENCE_EXPORT_UNCONFIGURED');
    assert.equal(resolveSupportEvidenceKey({ SUPPORT_EVIDENCE_BUNDLE_KEY: KEY }), KEY);
  });

  test('transient database errors are retried with backoff, then succeed', async () => {
    const { db, id } = await seedCase();
    const cases = db.collection('support_cases');
    const realFindOne = cases.findOne.bind(cases);
    let calls = 0;
    cases.findOne = async (filter) => {
      calls += 1;
      if (calls < 3) throw new Error('connection reset');
      return realFindOne(filter);
    };
    const delays = [];
    const result = await exportSupportEvidence(exportArgs(db, id, owner, { delayMs: 10, sleep: async (ms) => { delays.push(ms); } }));
    assert.equal(result.audience, 'user');
    assert.equal(calls, 3);
    assert.deepEqual(delays, [10, 20]);
  });

  test('a persistent outage surfaces as retryable 503 after the retry budget', async () => {
    const { db, id } = await seedCase();
    const cases = db.collection('support_cases');
    let calls = 0;
    cases.findOne = async () => {
      calls += 1;
      throw new Error('mongo down');
    };
    await assert.rejects(exportSupportEvidence(exportArgs(db, id, owner, { retries: 2 })), (e) => e.code === 'SUPPORT_UNAVAILABLE' && e.status === 503);
    assert.equal(calls, 3);
  });
});
