import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/api/auth';
import { auditLog } from '@/lib/api/audit';
import { getDb } from '@/lib/mongodb';
import { COLLECTIONS } from '@/lib/backend/schemaContracts';
import { RiskScoringAuthorizationError } from '@/lib/security/riskScoring';
import {
  HIGH_IMPACT_LEDGER_ACTIONS,
  createHighImpactAnomalyMonitor,
} from '@/lib/security/highImpactAnomaly';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ROUTE = 'admin/security/anomalies';

// Module-scoped so a signal already delivered to the audit log is not
// re-delivered on every poll (the set is in memory and resets on restart).
const monitor = createHighImpactAnomalyMonitor({
  loadEvents: async ({ since, limit }) => {
    const db = await getDb();
    return db
      .collection(COLLECTIONS.auditLedger)
      .find(
        { action: { $in: Object.keys(HIGH_IMPACT_LEDGER_ACTIONS) }, createdAt: { $gte: since } },
        { projection: { _id: 1, actor: 1, action: 1, target: 1, createdAt: 1 } },
      )
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
  },
  onAnomaly: async (signal) => {
    auditLog({ event: 'high_impact_anomaly', route: ROUTE, method: 'GET', actor: signal.actor, reason: `${signal.type}:${signal.severity}` });
  },
});

/** GET /api/admin/security/anomalies — suspicious high-impact action patterns (#1306). */
export async function GET(request) {
  const authorization = await requirePermission(request, 'operations:read', { allowService: true });
  if (!authorization.ok) {
    return NextResponse.json({ error: 'Forbidden: operations access required' }, { status: authorization.status });
  }

  try {
    const result = await monitor.scan({ actor: authorization.user });
    return NextResponse.json({ ok: true, data: result }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof RiskScoringAuthorizationError) {
      return NextResponse.json({ error: 'Forbidden: operations access required' }, { status: 403 });
    }
    console.error('[admin/security/anomalies] scan failed:', error?.code || error?.name);
    return NextResponse.json({ error: 'Anomaly scan temporarily unavailable', retryable: true }, { status: 503, headers: { 'Retry-After': '30' } });
  }
}
