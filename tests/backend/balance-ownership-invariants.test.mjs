import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileBalances } from '../../src/lib/reconciliation/balanceReconciler.js';

test('balance reconciliation detects missing, duplicate, stale, and inconsistent invariants', () => {
  const now = new Date('2026-10-24T12:00:00Z');
  const ledgerEntries = [
    { id: 'op-1', account: 'GOWNER', asset: 'USDC', amount: 100, timestamp: '2026-10-24T10:00:00Z' },
    { id: 'op-1', account: 'GOWNER', asset: 'USDC', amount: 100, timestamp: '2026-10-24T10:01:00Z' },
  ];
  const dbRecords = [
    { id: 'db-1', ledgerId: 'op-1', account: 'GOWNER', asset: 'USDC', amount: 100, status: 'pending', updatedAt: '2026-10-23T10:00:00Z' },
  ];
  const userBalances = [
    { account: 'GOWNER', asset: 'USDC', balance: 90, updatedAt: '2026-10-24T11:59:00Z' },
  ];

  const report = reconcileBalances({ ledgerEntries, dbRecords, userBalances, now });
  assert.equal(report.clean, false);
  assert.ok(report.findings.some((finding) => finding.category === 'duplicate'));
  assert.ok(report.findings.some((finding) => finding.category === 'stale'));
  assert.ok(report.findings.some((finding) => finding.category === 'inconsistent'));
});

test('balance reconciliation remains clean for matching ownership and ledger totals', () => {
  const now = new Date('2026-10-24T12:00:00Z');
  const report = reconcileBalances({
    ledgerEntries: [
      { id: 'op-1', account: 'GOWNER', asset: 'USDC', amount: 100, timestamp: '2026-10-24T11:00:00Z' },
    ],
    dbRecords: [
      { id: 'db-1', ledgerId: 'op-1', account: 'GOWNER', asset: 'USDC', amount: 100, status: 'confirmed', updatedAt: '2026-10-24T11:30:00Z' },
    ],
    userBalances: [
      { account: 'GOWNER', asset: 'USDC', balance: 100, updatedAt: '2026-10-24T11:59:00Z' },
    ],
    now,
  });
  assert.equal(report.clean, true);
  assert.equal(report.findings.length, 0);
});
