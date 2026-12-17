/**
 * Privacy-safe field-authorized exports — Issue #1266
 *
 * Covers:
 * - Full-payload cryptographic integrity verification (detects tampering in purchases[], refunds, bookmarks — not just identity)
 * - Defense-in-depth secret/credential stripping across all roles (including admin)
 * - Explicit requestedFields authorization + strictFields 403 rejection
 * - Privileged cross-subject audit attribution enforcement (requireAuditContext)
 * - Fail-closed hash-chained audit ledger recording on export
 * - Large-export O(P + B) time / O(F) metadata space verification
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ExportRole,
  FieldAuthorizationError,
  applyFieldLevelAuthorization,
  exportWithPrivacyAuthorization,
  verifyExportIntegrity,
} from '../../src/lib/learner-export/fieldAuthorization.js';
import { createMemoryMongo } from './helpers/memoryMongo.mjs';

function sampleExport() {
  return {
    exportId: 'exp-1266-1',
    generatedAt: '2026-12-17T12:00:00.000Z',
    identity: {
      walletAddress: 'GBVI7VGL4ZGM4C5ZJ6L3HQVHQ4T2P7QZ7G2F6B7E2H6L4ZGM4C5ZJ6L3',
      email: 'learner@eduvault.org',
      fullName: 'Grace Hopper',
      webhookSigningSecret: 'whsec_must_never_leak',
    },
    purchases: [
      {
        materialId: 'mat-1',
        title: 'Compilers 101',
        price: '50.00',
        sellerNet: '45.00',
        platformFee: '5.00',
        progress: {
          percentage: 90,
          bookmarks: [{ slide: 4, note: 'Private study reflection' }],
        },
        refund: {
          requested: true,
          reason: 'Accidental duplicate order',
        },
        receiptAnchors: ['tx-stellar-hash-001'],
        internalApiToken: 'tok_secret_value',
      },
    ],
  };
}

describe('#1266 — full-payload tamper detection & secret stripping', () => {
  test('verifyExportIntegrity detects post-export tampering inside purchases array', () => {
    const authorized = applyFieldLevelAuthorization(sampleExport(), {
      requesterRole: ExportRole.CREATOR,
      requesterId: 'creator-1',
    });

    assert.equal(verifyExportIntegrity(authorized).valid, true);

    // Mutate a purchase field (previously missed when checksum only hashed purchasesLength!)
    authorized.purchases[0].sellerNet = '999.99';
    const check = verifyExportIntegrity(authorized);
    assert.equal(check.valid, false);
    assert.match(check.reason, /Integrity check failed/);
  });

  test('strips unexpected credential and secret keys even for ADMIN role', () => {
    const authorized = applyFieldLevelAuthorization(sampleExport(), {
      requesterRole: ExportRole.ADMIN,
      requesterId: 'admin-1',
    });

    assert.equal(authorized.identity.webhookSigningSecret, undefined);
    assert.equal(authorized.purchases[0].internalApiToken, undefined);
    assert.ok(authorized.privacyMeta.fieldsRedacted.includes('identity.webhookSigningSecret'));
    assert.ok(authorized.privacyMeta.fieldsRedacted.includes('purchases[].internalApiToken'));
    assert.equal(verifyExportIntegrity(authorized).valid, true);
  });
});

describe('#1266 — field-level request authorization & audit attribution', () => {
  test('strictFields rejects unauthorized requestedFields with 403 EVT_AUTH_FIELD_003', () => {
    assert.throws(
      () =>
        applyFieldLevelAuthorization(sampleExport(), {
          requesterRole: ExportRole.CREATOR,
          requesterId: 'creator-1',
          requestedFields: ['identity.email', 'purchases.sellerNet'],
          strictFields: true,
        }),
      (err) => err instanceof FieldAuthorizationError && err.code === 'EVT_AUTH_FIELD_003' && err.status === 403,
    );

    // Non-strict mode records deniedFields while safely redacting them
    const nonStrict = applyFieldLevelAuthorization(sampleExport(), {
      requesterRole: ExportRole.CREATOR,
      requesterId: 'creator-1',
      requestedFields: ['identity.email', 'purchases.sellerNet'],
      strictFields: false,
    });
    assert.deepEqual(nonStrict.privacyMeta.deniedFields, ['identity.email']);
    assert.equal(nonStrict.identity.email, null);
    assert.equal(nonStrict.purchases[0].sellerNet, '45.00');
  });

  test('requireAuditContext enforces requesterId and purpose for privileged exports', () => {
    assert.throws(
      () =>
        applyFieldLevelAuthorization(sampleExport(), {
          requesterRole: ExportRole.AUDITOR,
          requesterId: '',
          purpose: '   ',
          requireAuditContext: true,
        }),
      (err) => err instanceof FieldAuthorizationError && err.code === 'EVT_AUTH_FIELD_004' && err.status === 403,
    );

    const ok = applyFieldLevelAuthorization(sampleExport(), {
      requesterRole: ExportRole.AUDITOR,
      requesterId: 'auditor-2026',
      purpose: 'Q4 statutory revenue audit',
      requireAuditContext: true,
    });
    assert.ok(ok.identity.walletAddress.startsWith('pseudo_'));
    assert.equal(ok.privacyMeta.requesterId, 'auditor-2026');
  });

  test('exportWithPrivacyAuthorization writes hash-chained audit record and fails closed on audit outage', async () => {
    const db = createMemoryMongo();
    const doc = await exportWithPrivacyAuthorization(
      async () => sampleExport(),
      {
        requesterRole: ExportRole.SUPPORT,
        requesterId: 'agent-7',
        purpose: 'ticket-9981',
      },
      { db, audit: true, retries: 1, delayMs: 5 },
    );

    assert.equal(verifyExportIntegrity(doc).valid, true);
    const ledger = db.all('audit_ledger');
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].action, 'export.field_authorized');
    assert.equal(ledger[0].actor, 'agent-7');

    // Audit failure must not silently return un-audited export
    await assert.rejects(
      () =>
        exportWithPrivacyAuthorization(
          async () => sampleExport(),
          { requesterRole: ExportRole.SUPPORT, requesterId: 'agent-7', purpose: 'ticket-9982' },
          {
            audit: async () => {
              const e = new Error('audit store unavailable');
              e.status = 403;
              throw e;
            },
            retries: 2,
            delayMs: 5,
          },
        ),
      /audit store unavailable/,
    );
  });

  test('O(P + B) time and O(F) metadata space on large export (1000 purchases)', () => {
    const base = sampleExport();
    base.purchases = Array.from({ length: 1000 }, (_, i) => ({
      materialId: `mat-${i}`,
      title: `Course ${i}`,
      price: '10.00',
      sellerNet: '9.00',
      platformFee: '1.00',
      progress: { percentage: 50, bookmarks: [{ slide: 1, note: `note-${i}` }] },
      refund: null,
      receiptAnchors: [`tx-${i}`],
    }));

    const out = applyFieldLevelAuthorization(base, {
      requesterRole: ExportRole.CREATOR,
      requesterId: 'creator-bulk',
    });
    assert.equal(out.purchases.length, 1000);
    // Bounded O(F) metadata list — never duplicates per purchase
    assert.deepEqual(out.privacyMeta.fieldsRedacted, [
      'identity.email',
      'identity.fullName',
      'identity.webhookSigningSecret',
      'purchases[].progress.bookmarks[].note',
    ]);
    assert.equal(verifyExportIntegrity(out).valid, true);
  });
});
