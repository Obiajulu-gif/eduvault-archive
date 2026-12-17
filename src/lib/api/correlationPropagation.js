/**
 * End-to-end request correlation ID propagation — Issue #1125
 *
 * Provides utilities to:
 * 1. Extract or generate a correlation ID from an incoming Next.js request.
 * 2. Inject it into outgoing fetch calls so downstream services receive it.
 * 3. Stamp it on all JSON responses via a response header.
 * 4. Propagate through retry loops with an attempt counter suffix.
 *
 * The correlation ID is threaded via AsyncLocalStorage when available, so
 * it survives multiple await boundaries within a single request handler
 * without passing it explicitly.
 */

import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const CORRELATION_HEADER = 'x-correlation-id';
export const ATTEMPT_HEADER = 'x-attempt';
export const TRACEPARENT_HEADER = 'traceparent';
export const CLIENT_NAME_HEADER = 'x-client-name';
export const CLIENT_VERSION_HEADER = 'x-client-version';

const MAX_ID_LENGTH = 64;
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
// W3C Trace Context Level 1: version(2 hex)-traceId(32 hex)-parentId(16 hex)-flags(2 hex)
const W3C_TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const AUTHORIZED_TRACE_ROLES = new Set(['admin', 'operator', 'service', 'auditor']);

const store = new AsyncLocalStorage();

export class CorrelationAuthorizationError extends Error {
  constructor(message = 'Unauthorized correlation trace operation') {
    super(message);
    this.name = 'CorrelationAuthorizationError';
    this.code = 'CORRELATION_FORBIDDEN';
    this.status = 403;
  }
}

/**
 * Validates whether an actor is authorized to inspect, filter, or replay
 * cross-request correlation traces (O(1) time, O(1) space).
 *
 * @param {object|null} actor - { id, role, permissions? }
 * @param {object} [opts]
 * @param {string|null} [opts.targetOwnerId] - Owner of the traced resource (optional)
 * @param {string} [opts.action='trace:read']
 * @returns {boolean}
 */
export function assertCorrelationAuthorized(actor, { targetOwnerId = null, action = 'trace:read' } = {}) {
  if (!actor || typeof actor !== 'object') {
    throw new CorrelationAuthorizationError(`Actor is required for ${action}`);
  }
  const role = String(actor.role || '').toLowerCase();
  const permissions = Array.isArray(actor.permissions) ? actor.permissions : [];
  if (AUTHORIZED_TRACE_ROLES.has(role) || permissions.includes('observability:read') || permissions.includes('jobs:retry')) {
    return true;
  }
  const actorId = actor.id ?? actor.sub ?? null;
  if (action === 'trace:read' && targetOwnerId && actorId && String(actorId) === String(targetOwnerId)) {
    return true;
  }
  throw new CorrelationAuthorizationError(
    `Actor "${actorId || 'anonymous'}" with role "${role || 'none'}" is not authorized for ${action}`
  );
}

/**
 * Generates a W3C Trace Context v00 traceparent string (O(1) time & space).
 *
 * @param {string} [traceId] - Optional existing 32-hex trace ID to preserve trace continuity.
 * @returns {string}
 */
export function generateTraceparent(traceId = null) {
  const validTraceId =
    typeof traceId === 'string' && /^[0-9a-f]{32}$/.test(traceId) && traceId !== ZERO_TRACE_ID
      ? traceId
      : crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  return `00-${validTraceId}-${spanId}-01`;
}

/**
 * Extracts and validates a W3C traceparent header value.
 * Rejects version "ff" and all-zero trace-id/parent-id per W3C Trace Context spec.
 *
 * @param {Request|Headers|object} requestOrHeaders
 * @returns {string|null}
 */
export function extractTraceparent(requestOrHeaders) {
  let raw = null;
  if (requestOrHeaders) {
    const headers =
      typeof requestOrHeaders.headers?.get === 'function'
        ? requestOrHeaders.headers
        : requestOrHeaders;
    if (typeof headers.get === 'function') {
      raw = headers.get(TRACEPARENT_HEADER);
    } else if (typeof headers === 'object') {
      raw = headers[TRACEPARENT_HEADER] ?? headers.Traceparent ?? null;
    }
  }
  if (!raw) return null;
  const normalized = String(raw).trim().toLowerCase();
  const match = W3C_TRACEPARENT_RE.exec(normalized);
  if (!match) return null;
  const [, version, traceId, spanId] = match;
  if (version === 'ff' || traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) {
    return null;
  }
  return normalized;
}

/**
 * Validates and normalizes an explicit correlation ID, returning a fresh UUID if invalid.
 *
 * @param {string|null|undefined} candidate
 * @returns {string}
 */
export function sanitizeCorrelationId(candidate) {
  if (candidate !== null && candidate !== undefined) {
    const trimmed = String(candidate).trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_ID_LENGTH && SAFE_ID_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

/**
 * Extracts the correlation ID from request headers or generates a new one.
 * Rejects values that are too long or contain unsafe characters.
 *
 * @param {Request|Headers|object} requestOrHeaders
 * @returns {string}
 */
export function extractCorrelationId(requestOrHeaders) {
  let raw = null;
  if (requestOrHeaders) {
    const headers =
      typeof requestOrHeaders.headers?.get === 'function'
        ? requestOrHeaders.headers
        : requestOrHeaders;
    if (typeof headers.get === 'function') {
      raw = headers.get(CORRELATION_HEADER) ?? headers.get('x-request-id');
    } else if (typeof headers === 'object') {
      raw =
        headers[CORRELATION_HEADER] ??
        headers['x-request-id'] ??
        headers['X-Correlation-Id'] ??
        null;
    }
  }
  if (raw) {
    const trimmed = String(raw).trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_ID_LENGTH && SAFE_ID_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

/**
 * Returns the correlation ID bound to the current async context, or null.
 *
 * @returns {string|null}
 */
export function getCurrentCorrelationId() {
  return store.getStore()?.correlationId ?? null;
}

/**
 * Returns the full trace context bound to the current async context, or null.
 *
 * @returns {{ correlationId: string, traceparent: string|null, parentCorrelationId: string|null }|null}
 */
export function getCurrentTraceContext() {
  return store.getStore() ?? null;
}

/**
 * Runs `fn` inside a context with the given correlationId available via
 * `getCurrentCorrelationId()`.
 *
 * @param {string} correlationId
 * @param {Function} fn
 * @param {{ traceparent?: string|null, parentCorrelationId?: string|null }} [extraContext]
 * @returns {Promise<*>}
 */
export function runWithCorrelationId(correlationId, fn, extraContext = {}) {
  const prev = store.getStore();
  return store.run(
    {
      correlationId,
      traceparent: extraContext.traceparent ?? prev?.traceparent ?? null,
      parentCorrelationId: extraContext.parentCorrelationId ?? prev?.parentCorrelationId ?? null,
    },
    fn
  );
}

/**
 * Captures a serializable correlation envelope from the active AsyncLocalStorage
 * context (or explicit overrides) for persistence across job queues / outbox boundaries.
 * Time: O(1), Space: O(1).
 *
 * @param {{ correlationId?: string|null, traceparent?: string|null, parentCorrelationId?: string|null }} [explicit]
 * @returns {{ correlationId: string, traceparent: string, parentCorrelationId: string|null }}
 */
export function captureWorkerCorrelationContext(explicit = {}) {
  const current = store.getStore();
  const correlationId = sanitizeCorrelationId(explicit?.correlationId ?? current?.correlationId);
  const existingTraceparent =
    extractTraceparent({ [TRACEPARENT_HEADER]: explicit?.traceparent }) ??
    current?.traceparent ??
    null;
  const traceparent = existingTraceparent || generateTraceparent();
  const parentCorrelationId = explicit?.parentCorrelationId ?? current?.parentCorrelationId ?? null;
  return { correlationId, traceparent, parentCorrelationId };
}

/**
 * Re-establishes AsyncLocalStorage correlation context inside a background worker
 * or outbox processor from a persisted job/intent envelope. Generates a fresh child
 * W3C span ID on the same trace ID so distributed traces link API -> worker hops.
 * Time: O(1), Space: O(1).
 *
 * @param {object|null} envelope - Job or outbox document containing correlationId / traceparent
 * @param {Function} fn - (traceContext) => Promise<*> | *
 * @returns {Promise<*>|*}
 */
export function runWorkerWithCorrelation(envelope, fn) {
  const correlationId = sanitizeCorrelationId(envelope?.correlationId ?? getCurrentCorrelationId());
  const parentTraceparent = extractTraceparent({ [TRACEPARENT_HEADER]: envelope?.traceparent });
  const traceId = parentTraceparent ? parentTraceparent.split('-')[1] : null;
  const workerTraceparent = generateTraceparent(traceId);
  const traceContext = {
    correlationId,
    traceparent: workerTraceparent,
    parentCorrelationId: envelope?.parentCorrelationId ?? null,
  };
  return store.run(traceContext, () => fn(traceContext));
}

/**
 * Builds Stellar RPC / Horizon compatible outbound HTTP headers carrying
 * correlation ID, W3C traceparent, retry attempt counter, and Stellar SDK
 * client identification (`X-Client-Name` / `X-Client-Version`).
 *
 * @param {object} [opts]
 * @returns {Record<string, string>}
 */
export function buildStellarRequestHeaders({
  correlationId,
  traceparent,
  attempt = 1,
  clientName = 'eduvault',
  clientVersion = '0.1.0',
  extra = {},
} = {}) {
  const current = store.getStore();
  const id = sanitizeCorrelationId(correlationId ?? current?.correlationId);
  const tp =
    extractTraceparent({ [TRACEPARENT_HEADER]: traceparent }) ??
    current?.traceparent ??
    generateTraceparent();
  return {
    [CORRELATION_HEADER]: id,
    [TRACEPARENT_HEADER]: tp,
    [ATTEMPT_HEADER]: String(attempt),
    [CLIENT_NAME_HEADER]: String(clientName),
    [CLIENT_VERSION_HEADER]: String(clientVersion),
    ...extra,
  };
}

/**
 * Builds a Headers object (or plain object) that propagates the correlation
 * ID and an attempt counter to an outgoing fetch call.
 *
 * @param {object} [opts]
 * @param {string} [opts.correlationId] - Explicit ID; falls back to context store.
 * @param {number} [opts.attempt=1]
 * @param {Record<string,string>} [opts.extra] - Additional headers to merge.
 * @returns {Record<string, string>}
 */
export function buildPropagationHeaders({ correlationId, attempt = 1, extra = {} } = {}) {
  const id = correlationId ?? getCurrentCorrelationId() ?? crypto.randomUUID();
  return {
    [CORRELATION_HEADER]: id,
    [ATTEMPT_HEADER]: String(attempt),
    ...extra,
  };
}

/**
 * Wraps `fetch` to automatically inject the current correlation ID into
 * outgoing requests.
 *
 * @param {typeof fetch} [fetchImpl] - Defaults to global fetch.
 * @returns {typeof fetch}
 */
export function createCorrelatedFetch(fetchImpl = fetch) {
  return function correlatedFetch(input, init = {}) {
    const ctx = store.getStore();
    const correlationId = ctx?.correlationId ?? null;
    if (!correlationId) return fetchImpl(input, init);

    const existingHeaders =
      init.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : (init.headers ?? {});

    const merged = {
      ...existingHeaders,
      [CORRELATION_HEADER]: existingHeaders[CORRELATION_HEADER] ?? correlationId,
    };
    if (ctx?.traceparent && !merged[TRACEPARENT_HEADER]) {
      merged[TRACEPARENT_HEADER] = ctx.traceparent;
    }

    return fetchImpl(input, { ...init, headers: merged });
  };
}

/**
 * Next.js Route Handler wrapper: extracts or generates a correlation ID,
 * binds it to the async context, and stamps it on the response.
 *
 * Usage in a route handler:
 *   export const GET = withCorrelation(async (req) => {
 *     const id = getCurrentCorrelationId();
 *     return Response.json({ id });
 *   });
 *
 * @param {Function} handler - (request: Request, correlationId: string) => Response|Promise<Response>
 * @returns {Function}
 */
export function withCorrelation(handler) {
  return async function correlationWrapper(request, ...rest) {
    const correlationId = extractCorrelationId(request);
    const traceparent = extractTraceparent(request) ?? generateTraceparent();

    return runWithCorrelationId(
      correlationId,
      async () => {
        let response;
        try {
          response = await handler(request, correlationId, ...rest);
        } catch (err) {
          // Stamp correlation ID on error responses even when the handler throws
          const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
          const body = JSON.stringify({
            success: false,
            correlationId,
            error: {
              ...(err?.code ? { code: err.code } : {}),
              message: err?.message ?? 'Internal server error',
            },
          });
          response = new Response(body, {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        // Stamp correlation ID and traceparent headers on the response
        if (response instanceof Response) {
          const headers = new Headers(response.headers);
          if (!headers.has(CORRELATION_HEADER)) {
            headers.set(CORRELATION_HEADER, correlationId);
          }
          if (!headers.has(TRACEPARENT_HEADER)) {
            headers.set(TRACEPARENT_HEADER, traceparent);
          }
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }

        return response;
      },
      { traceparent }
    );
  };
}

/**
 * Retry helper that propagates the correlation ID and increments the attempt
 * counter on each retry.
 *
 * @param {Function} fn - (attempt: number, headers: object) => Promise<*>
 * @param {object} [opts]
 * @param {number} [opts.maxAttempts=3]
 * @param {number} [opts.delayMs=0]
 * @param {Function} [opts.isRetryable] - (error) => boolean
 * @returns {Promise<*>}
 */
export async function retryWithCorrelation(fn, { maxAttempts = 3, delayMs = 0, isRetryable = () => true } = {}) {
  const correlationId = getCurrentCorrelationId() ?? crypto.randomUUID();
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const headers = buildPropagationHeaders({ correlationId, attempt });
    try {
      return await fn(attempt, headers);
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts || !isRetryable(err)) throw err;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  throw lastError;
}
