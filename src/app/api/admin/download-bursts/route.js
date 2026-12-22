export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { requirePermission } from '@/lib/api/auth';
import {
  DOWNLOAD_BURST_DIMENSIONS,
  DOWNLOAD_BURST_SIGNALS,
  DOWNLOAD_BURST_SIGNAL_COLLECTION,
  downloadBurstController,
} from '@/lib/downloads/downloadBurstTelemetry';
import logger from '@/lib/logger';

/**
 * GET /api/admin/download-bursts
 *
 * Operations observability for suspicious download bursts (#1214). Returns the
 * burst signals raised by `lib/downloads/downloadBurstTelemetry` together with
 * the active policy and rollout mode, so on-call can answer "is anyone
 * scraping, and would enforce mode have blocked them?" without log spelunking.
 *
 * Query params: signal, dimension, materialId, actor, ip, sinceMs, limit.
 * `actor`/`ip` are hashed by the controller before comparison, so raw
 * identifiers never appear in a URL that lands in an access log.
 */
export async function GET(req) {
  const auth = await requirePermission(req, 'operations:read', { allowService: true });
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const { searchParams } = new URL(req.url);
  const signal = searchParams.get('signal') || undefined;
  const dimension = searchParams.get('dimension') || undefined;
  const materialId = searchParams.get('materialId') || undefined;
  const actor = searchParams.get('actor') || undefined;
  const ip = searchParams.get('ip') || undefined;
  const sinceMsParam = searchParams.get('sinceMs');
  const limitParam = searchParams.get('limit');

  if (signal && !DOWNLOAD_BURST_SIGNALS.includes(signal)) {
    return NextResponse.json(
      { error: `signal must be one of: ${DOWNLOAD_BURST_SIGNALS.join(', ')}` },
      { status: 400 }
    );
  }

  if (dimension && !DOWNLOAD_BURST_DIMENSIONS.includes(dimension)) {
    return NextResponse.json(
      { error: `dimension must be one of: ${DOWNLOAD_BURST_DIMENSIONS.join(', ')}` },
      { status: 400 }
    );
  }

  const sinceMs = sinceMsParam ? Number(sinceMsParam) : undefined;
  if (sinceMs !== undefined && (!Number.isFinite(sinceMs) || sinceMs <= 0)) {
    return NextResponse.json({ error: 'sinceMs must be a positive number' }, { status: 400 });
  }

  const data = downloadBurstController.getEvents({
    signal,
    dimension,
    materialId,
    actor,
    ip,
    sinceMs,
    limit: limitParam ? Number(limitParam) : 100,
  });

  return NextResponse.json(
    {
      success: true,
      data: {
        ...data,
        signals: DOWNLOAD_BURST_SIGNALS,
        dimensions: DOWNLOAD_BURST_DIMENSIONS,
        collection: DOWNLOAD_BURST_SIGNAL_COLLECTION,
      },
    },
    { status: 200 }
  );
}

/**
 * POST /api/admin/download-bursts
 *
 * Two actions, both for recovery rather than routine use:
 *   - `reset` (default): clear burst windows/signals for one actor, ip or
 *     material after a false positive, so a legitimate bulk exporter is not
 *     held at `blocked` for a full window.
 *   - `setMode`: flip this process's rollout mode (see the runbook) without a
 *     redeploy if `enforce` turns out to be too aggressive.
 */
export async function POST(req) {
  const auth = await requirePermission(req, 'admin:access');
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const body = await req.json().catch(() => ({}));
  const { action = 'reset', actor, ip, materialId, clearEvents, mode } = body || {};

  if (action === 'setMode') {
    if (!['off', 'shadow', 'enforce'].includes(mode)) {
      return NextResponse.json(
        { error: 'mode must be one of: off, shadow, enforce' },
        { status: 400 }
      );
    }
    const applied = downloadBurstController.setMode(mode);
    logger.warn(
      { actor: auth.user?.sub || auth.user?.id || 'admin', mode: applied },
      'Download burst telemetry mode changed by admin'
    );
    return NextResponse.json({ success: true, mode: applied }, { status: 200 });
  }

  if (action !== 'reset') {
    return NextResponse.json({ error: 'action must be one of: reset, setMode' }, { status: 400 });
  }

  const cleared = downloadBurstController.reset({ actor, ip, materialId, clearEvents });

  logger.info(
    {
      actor: auth.user?.sub || auth.user?.id || 'admin',
      scope: {
        actorScoped: Boolean(actor),
        ipScoped: Boolean(ip),
        materialScoped: Boolean(materialId),
      },
      clearEvents: Boolean(clearEvents),
    },
    'Download burst telemetry reset by admin'
  );

  return NextResponse.json(
    {
      success: true,
      reset: true,
      scope: {
        actorScoped: Boolean(actor),
        ipScoped: Boolean(ip),
        materialScoped: Boolean(materialId),
        clearEvents: Boolean(clearEvents),
      },
      cleared,
    },
    { status: 200 }
  );
}
