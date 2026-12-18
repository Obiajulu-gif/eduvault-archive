/**
 * GET /api/learner-export
 *
 * Export learner library data with privacy-safe field-level authorization (#1017).
 * Supports subject learners, creators, customer support agents, external auditors,
 * and administrators with strict role-based masking, redaction, and audit metadata.
 *
 * Authorization (#790)
 * ────────────────────
 * The export exposes purchase history and PII, so it is scoped strictly to
 * the authenticated session user. The caller can never request another
 * user's export: every query is filtered by the wallet address resolved from
 * the session, not from a client-supplied header or parameter.
 *
 * Feature flag (#797)
 * ────────────────────
 * Gated behind FEATURE_FLAG_LEARNER_DATA_EXPORT. When the flag is off (the
 * safe default) the endpoint returns 503 — missing configuration falls back
 * to the safer behavior of not exposing data.
 *
 * Retention (#790)
 * ────────────────
 * Exports are generated on demand and never stored server-side, so there is
 * no artifact to expire. The response carries a `retention` block and
 * `Cache-Control: no-store` so intermediaries don't cache it.
 *
 * Query parameters:
 *   redaction  — 'full' | 'partial' | 'minimal'  (default: 'partial')
 *   purpose    — string business justification (optional)
 *
 * Response:
 *   200 application/json — LearnerExport document (see src/lib/learner-export/schema.js)
 *   401 — not authenticated
 *   403 — account suspended
 *   503 — feature flag disabled
 *   500 — internal error
 *
 * Error codes: EVT_AUTH_001, EVT_AUTH_FIELD_001, EVT_AUTH_FIELD_002, EVT_ENTITLEMENT_004
 */

import { NextResponse } from 'next/server';
import { getDb } from '@/lib/mongodb';
import { requireActiveUser } from '@/lib/api/auth';
import { withApiHardening } from '@/lib/api/hardening';
import { isFeatureFlagEnabled, resolveFeatureFlag } from '@/lib/featureFlags';
import { buildLearnerExport } from '../../../lib/learner-export/buildLearnerExport.js';
import { RedactionLevel, validateExport } from '../../../lib/learner-export/schema.js';
import {
  exportWithPrivacyAuthorization,
  ExportRole,
  FieldAuthorizationError,
} from '../../../lib/learner-export/fieldAuthorization.js';
import {
  describeBackpressureRejection,
  getExpensiveOperationGate,
} from '../../../lib/queue/expensiveOperationGate.js';

// Building an export loads every purchase, refund, entitlement and progress
// record for a learner. Bound how many run at once per instance (#1233).
const LEARNER_EXPORT_GATE_OPTIONS = Object.freeze({
  maxConcurrent: Number(process.env.LEARNER_EXPORT_MAX_CONCURRENT) || 2,
  maxQueued: Number(process.env.LEARNER_EXPORT_MAX_QUEUED) || 10,
  maxPerPrincipal: 1,
  queueTimeoutMs: Number(process.env.LEARNER_EXPORT_QUEUE_TIMEOUT_MS) || 10_000,
});

const PRIVILEGED_SESSION_ROLES = new Map([
  ['admin', ExportRole.ADMIN],
  ['support', ExportRole.SUPPORT],
  ['support_agent', ExportRole.SUPPORT],
  ['external_auditor', ExportRole.AUDITOR],
  ['auditor', ExportRole.AUDITOR],
]);

function resolveSessionExportRole(sessionUser, isCrossSubject) {
  const raw = String(sessionUser?.role || '').toLowerCase();
  if (PRIVILEGED_SESSION_ROLES.has(raw)) {
    return isCrossSubject ? PRIVILEGED_SESSION_ROLES.get(raw) : ExportRole.SUBJECT;
  }
  return ExportRole.SUBJECT;
}

export async function GET(request) {
  return withApiHardening(
    request,
    { route: 'learner-export-get', rateLimit: { limit: 30, windowMs: 60_000 } },
    async () => {
      // ── 1. Session authentication (NEVER trust client x-wallet-address / x-requester-role) ──
      const auth = await requireActiveUser(request);
      if (!auth || !auth.ok) {
        const status = auth?.status === 403 ? 403 : 401;
        return NextResponse.json(
          {
            error: {
              code: status === 403 ? 'EVT_AUTH_002' : 'EVT_AUTH_001',
              message:
                status === 403
                  ? 'Account suspended. Export access denied.'
                  : 'Authentication required. Please sign in to export your library.',
              retryable: false,
              supportAction: null,
            },
          },
          { status },
        );
      }

      const sessionUser = auth.user;
      const sessionWallet = sessionUser?.walletAddress || sessionUser?.walletAddressLower || null;

      // ── 2. Feature flag guardrail (fail closed to safe default = false) ──
      let db;
      try {
        db = await getDb();
        const flag = typeof resolveFeatureFlag === 'function'
          ? await resolveFeatureFlag('LEARNER_DATA_EXPORT', db)
          : { enabled: isFeatureFlagEnabled('LEARNER_DATA_EXPORT') };
        if (!flag.enabled) {
          return NextResponse.json(
            {
              error: {
                code: 'FEATURE_DISABLED',
                message: 'Learner data export is currently disabled.',
                retryable: false,
                supportAction: null,
              },
            },
            { status: 503 },
          );
        }
      } catch (err) {
        if (!isFeatureFlagEnabled('LEARNER_DATA_EXPORT')) {
          return NextResponse.json(
            {
              error: {
                code: 'FEATURE_DISABLED',
                message: 'Learner data export is currently disabled.',
                retryable: false,
                supportAction: null,
              },
            },
            { status: 503 },
          );
        }
        console.error('[learner-export] DB connection error:', err);
        return NextResponse.json(
          {
            error: {
              code: 'EVT_ENTITLEMENT_004',
              message: 'Library export temporarily unavailable.',
              retryable: true,
              supportAction: 'retry_later',
            },
          },
          { status: 503 },
        );
      }

      // ── 3. Scope resolution & query params ───────────────────────────────
      const { searchParams } = new URL(request.url);
      const requestedSubject = searchParams.get('subjectWallet')?.trim() || null;
      const isCrossSubject = Boolean(
        requestedSubject && (!sessionWallet || requestedSubject.toLowerCase() !== sessionWallet.toLowerCase()),
      );

      const sessionRole = String(sessionUser?.role || '').toLowerCase();
      if (isCrossSubject && !PRIVILEGED_SESSION_ROLES.has(sessionRole)) {
        return NextResponse.json(
          {
            error: {
              code: 'EVT_AUTH_FIELD_002',
              message: 'Access Denied: You can only export your own learner library.',
              retryable: false,
              supportAction: null,
            },
          },
          { status: 403 },
        );
      }

      const targetWallet = isCrossSubject ? requestedSubject : sessionWallet;
      if (!targetWallet) {
        return NextResponse.json(
          {
            error: {
              code: 'EVT_AUTH_001',
              message: 'No wallet address associated with authenticated account.',
              retryable: false,
              supportAction: null,
            },
          },
          { status: 401 },
        );
      }

      const requesterRole = resolveSessionExportRole(sessionUser, isCrossSubject);
      const requesterId = String(sessionUser?._id || sessionUser?.sub || sessionWallet || 'unknown');
      // Cross-subject privileged exports require an explicit caller-supplied justification (no silent default).
      const purpose = isCrossSubject
        ? (searchParams.get('purpose') ?? '')
        : (searchParams.get('purpose') ?? 'library_export');
      const rawFields = searchParams.get('fields');
      const requestedFields = rawFields ? rawFields.split(',').map((f) => f.trim()).filter(Boolean) : null;
      const strictFields = searchParams.get('strictFields') === 'true';

      const rawRedaction = searchParams.get('redaction') ?? RedactionLevel.PARTIAL;
      let redactionLevel = Object.values(RedactionLevel).includes(rawRedaction)
        ? rawRedaction
        : RedactionLevel.PARTIAL;
      // Privileged cross-subject exports are never allowed to emit raw FULL PII directly from builder
      if (isCrossSubject && redactionLevel === RedactionLevel.FULL && requesterRole !== ExportRole.ADMIN) {
        redactionLevel = RedactionLevel.PARTIAL;
      }

      try {
        const walletRegex = new RegExp(`^${escapeRegex(targetWallet)}$`, 'i');

        const buildExport = () => exportWithPrivacyAuthorization(
          async () => {
            const subjectUser = isCrossSubject
              ? await db.collection('users').findOne(
                  { walletAddressLower: targetWallet.toLowerCase() },
                  { projection: { password: 0, webhookSigningSecret: 0, webhookSigningSecretPrevious: 0 } },
                )
              : sessionUser;

            const purchases = await db.collection('purchases')
              .find({ buyerAddress: { $regex: walletRegex } })
              .sort({ createdAt: -1 })
              .toArray();

            const materialIds = [...new Set(purchases.map((p) => p.materialId).filter(Boolean))];

            const [entitlements, refunds, materials, progressRecords] = await Promise.all([
              db.collection('entitlement_cache').find({ buyerAddress: { $regex: walletRegex } }).toArray(),
              db.collection('refunds').find({ buyerAddress: { $regex: walletRegex } }).toArray(),
              materialIds.length > 0
                ? db.collection('materials').find({ materialId: { $in: materialIds } }).toArray()
                : Promise.resolve([]),
              db.collection('learner_progress').find({ walletAddress: { $regex: walletRegex } }).toArray(),
            ]);

            const baseExport = buildLearnerExport({
              user: subjectUser || { walletAddress: targetWallet },
              purchases,
              entitlements,
              refunds,
              materials,
              progressRecords,
              redactionLevel,
            });

            const violations = validateExport(baseExport);
            if (violations.length > 0) {
              const schemaErr = new Error(`Export assembly schema violations: ${violations.join('; ')}`);
              schemaErr.code = 'EVT_EXPORT_SCHEMA';
              throw schemaErr;
            }
            return baseExport;
          },
          {
            requesterRole,
            requesterId,
            subjectWallet: isCrossSubject ? targetWallet : sessionWallet,
            purpose,
            requestedFields,
            strictFields,
            requireAuditContext: isCrossSubject,
          },
          { retries: 2, delayMs: 25 },
        );

        // Only authenticated, authorized callers reach the gate, so rejected
        // requests never consume export capacity (#1233).
        const gate = getExpensiveOperationGate('learner-export', LEARNER_EXPORT_GATE_OPTIONS);
        const privacySafeExport = await gate.run({ principal: requesterId, signal: request.signal, task: buildExport });

        return NextResponse.json(privacySafeExport, {
          status: 200,
          headers: {
            'Content-Disposition': `attachment; filename="eduvault-export-${Date.now()}.json"`,
            'Cache-Control': 'no-store',
            'x-export-role': requesterRole,
          },
        });
      } catch (err) {
        const busy = describeBackpressureRejection(err);
        if (busy) {
          return NextResponse.json(busy.body, { status: busy.status, headers: busy.headers });
        }
        if (err instanceof FieldAuthorizationError) {
          return NextResponse.json(
            {
              error: {
                code: err.code,
                message: err.message,
                retryable: false,
                supportAction: null,
              },
            },
            { status: err.status || 403 },
          );
        }

        console.error('[learner-export] unexpected error:', err);
        return NextResponse.json(
          {
            error: {
              code: 'EVT_ENTITLEMENT_004',
              message: 'Library export temporarily unavailable.',
              retryable: true,
              supportAction: 'retry_later',
            },
          },
          { status: 500 },
        );
      }
    },
  );
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
