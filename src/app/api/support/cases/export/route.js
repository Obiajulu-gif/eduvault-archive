/**
 * GET /api/support/cases/export?id=<caseId>
 *
 * Privacy-safe support evidence export (#1276). The case owner receives the
 * user view (user-visible events only); an admin receives the maintainer view
 * (all events, private note text redacted). Everyone else gets 404.
 *
 * Responses:
 *   200 — evidence export (see src/lib/backend/supportEvidenceExport.js)
 *   400 INVALID_INPUT — missing or malformed id
 *   401 — not signed in
 *   404 NOT_FOUND — unknown case, or not the caller's case
 *   409 TIMELINE_INTEGRITY_FAILURE — stored case failed verification; not exported
 *   429/503 EXPENSIVE_OPERATION_* — export capacity busy; honour Retry-After (#1233)
 *   500 EVIDENCE_EXPORT_FAILED | EVIDENCE_EXPORT_UNSAFE — bundle could not be built safely
 *   503 EVIDENCE_EXPORT_UNCONFIGURED | SUPPORT_UNAVAILABLE — retry later
 */
import { NextResponse } from 'next/server';
import { getDb } from '@/lib/mongodb';
import { requireActiveUser } from '@/lib/api/auth';
import { withApiHardening } from '@/lib/api/hardening';
import { exportSupportEvidence } from '@/lib/backend/supportEvidenceExport';
import { actorId, TrustError } from '@/lib/backend/trustRecords';
import { describeBackpressureRejection, getExpensiveOperationGate } from '@/lib/queue/expensiveOperationGate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const GATE_OPTIONS = Object.freeze({ maxConcurrent: 2, maxQueued: 8, maxPerPrincipal: 1, queueTimeoutMs: 10_000 });

async function handle(request) {
  const auth = await requireActiveUser(request);
  if (!auth.ok) return NextResponse.json({ error: 'Unauthorized' }, { status: auth.status });
  try {
    const db = await getDb();
    const id = new URL(request.url).searchParams.get('id');
    const gate = getExpensiveOperationGate('support-evidence-export', GATE_OPTIONS);
    const evidence = await gate.run({
      principal: actorId(auth.user),
      signal: request.signal,
      task: () => exportSupportEvidence({ db, user: auth.user, id }),
    });
    return NextResponse.json(evidence, {
      headers: {
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="support-evidence-${evidence.case.id}.json"`,
      },
    });
  } catch (error) {
    const busy = describeBackpressureRejection(error);
    if (busy) return NextResponse.json(busy.body, { status: busy.status, headers: busy.headers });
    return NextResponse.json({ error: error instanceof TrustError ? error.code : 'SUPPORT_UNAVAILABLE' },
      { status: error instanceof TrustError ? error.status : 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

export const GET = request => withApiHardening(request,
  { route: 'support-cases-export', rateLimit: { limit: 10, windowMs: 60_000 } }, () => handle(request));
