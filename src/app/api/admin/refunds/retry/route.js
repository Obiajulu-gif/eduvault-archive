export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { getDb } from '@/lib/mongodb';
import { requireAdmin } from '@/lib/api/auth';
import { retryFailedRefund, processApprovedRefund } from '@/lib/refunds/refundWorkflow';
import { IDEMPOTENCY_KEY_HEADER } from '@/lib/backend/idempotency';
import { RECEIPT_HEADER, REPLAYED_HEADER, withIdempotencyReceipt } from '@/lib/backend/idempotencyReceipts';
import { isAppError } from '@/lib/errors/AppError';
import { renderErrorResponse } from '@/lib/errors/renderErrorResponse';

/**
 * Explicit admin recovery action for a refund that hit a terminal `failed`
 * state (e.g. treasury shortage after exhausting automatic retries) — an
 * intentional human decision, not something the worker loops on forever.
 *
 * Idempotency receipts (Issue #1286, opt-in): when the request carries an
 * `Idempotency-Key` header (or `idempotencyKey` body field) the retry runs
 * behind `withIdempotencyReceipt`. A double-click or a client retry after a
 * dropped connection replays the original response (same status and body)
 * instead of answering 409 `not_in_failed_state`, and every response carries
 * a signed receipt (`idempotencyReceipt` body field, `Idempotency-Receipt`
 * header). Without a key the route behaves exactly as before.
 */
export async function POST(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin) {
      return NextResponse.json({ error: 'Unauthorized. Admin access required.' }, { status: 403 });
    }

    const body = await request.json().catch(() => ({}));
    const { refundId, reason } = body;

    if (!refundId || !ObjectId.isValid(refundId)) {
      return NextResponse.json({ error: 'Missing or invalid refundId' }, { status: 400 });
    }

    const db = await getDb();
    const actor = admin.walletAddress || admin.sub;
    const retryReason = typeof reason === 'string' ? reason.slice(0, 500) : null;

    const execute = async () => {
      const result = await retryFailedRefund({
        db,
        refundId: new ObjectId(refundId),
        actor,
        reason: retryReason,
      });

      if (!result.success) {
        return { status: 409, body: { error: result.reason } };
      }

      processApprovedRefund({ db, refund: result.refund, actor }).catch(() => {
        // Best-effort — the worker's own poll loop will retry this refund.
      });

      return { status: 202, body: { success: true, refund: result.refund } };
    };

    const idempotencyKey =
      request.headers.get(IDEMPOTENCY_KEY_HEADER)?.trim() ||
      (typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '');

    if (!idempotencyKey) {
      const { status, body: responseBody } = await execute();
      return NextResponse.json(responseBody, { status });
    }

    const { result, replayed, receipt } = await withIdempotencyReceipt(db, {
      operation: 'refund.retry',
      key: idempotencyKey,
      actor: { ...admin, id: actor },
      payload: { refundId: String(refundId), reason: retryReason },
      handler: execute,
    });

    return NextResponse.json(
      { ...result.body, idempotencyReceipt: receipt },
      {
        status: result.status,
        headers: { [RECEIPT_HEADER]: receipt.receiptId, [REPLAYED_HEADER]: String(replayed) },
      }
    );
  } catch (error) {
    if (isAppError(error)) {
      return renderErrorResponse(error, { request, legacyError: error.code });
    }
    console.error('POST /api/admin/refunds/retry error:', error);
    return NextResponse.json({ error: error.message || 'Server error' }, { status: 500 });
  }
}
