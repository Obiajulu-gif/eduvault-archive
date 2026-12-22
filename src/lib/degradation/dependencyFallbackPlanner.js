/**
 * src/lib/degradation/dependencyFallbackPlanner.js
 *
 * Dependency degradation matrix and fallback behavior (#1081).
 *
 * `health/dependencyChecker.js` (#843) answers "what state is each dependency
 * in?" and `degradationMatrix.js` (#956) answers "what should an operation do
 * when a service is in state X?". This module connects them:
 *
 *   dependency health report ──► per-service state ──► per-operation decision
 *
 * and adds the parts neither module covers:
 *
 *   - misconfigured  a misconfigured dependency is treated as unavailable
 *                    (fail closed) but marked NOT retryable, so clients do not
 *                    retry against a config error forever.
 *   - retry          `runWithFallback` retries a handler only when the
 *                    decision allows it, then returns the matrix's user-safe
 *                    degraded response.
 *   - authorization  `applyOperatorOverride` lets an admin relax a queue or
 *                    degrade decision for a non-critical operation (for
 *                    example to drain an email backlog), or force a block as a
 *                    kill switch. Overrides need a reason and expire, and a
 *                    critical operation that is blocked can never be relaxed.
 *
 * Everything here is pure: decisions are computed from the report passed in,
 * without touching the process-wide fallback registry, so the matrix can be
 * rendered from a saved report (see scripts/degradation-matrix.mjs).
 */

import { SERVICE_STATE, FALLBACK_ACTION } from '../fallback.js';
import { DEGRADATION_MATRIX, DEPENDENCY_TIER, createDegradedApiResponse, getDegradationPolicy } from '../degradationMatrix.js';
import { DEPENDENCY_STATUS, REQUIRED_DEPENDENCIES } from '../health/dependencyChecker.js';
import { hasPermission } from '../auth/permissions.js';

/** Which matrix service each health-check dependency feeds. */
export const HEALTH_TO_MATRIX = Object.freeze({
  [REQUIRED_DEPENDENCIES.DATABASE]: 'mongodb',
  [REQUIRED_DEPENDENCIES.STORAGE]: 'pinata',
  [REQUIRED_DEPENDENCIES.STELLAR]: 'stellar',
  // Missing contract IDs make on-chain operations impossible, so they count
  // against the Stellar row.
  [REQUIRED_DEPENDENCIES.CONTRACTS]: 'stellar',
  [REQUIRED_DEPENDENCIES.EMAIL]: 'email',
});

export const OVERRIDE_PERMISSION = 'operations:override';
export const MAX_OVERRIDE_MS = 4 * 60 * 60 * 1000;

const SEVERITY = { [SERVICE_STATE.HEALTHY]: 0, [SERVICE_STATE.DEGRADED]: 1, [SERVICE_STATE.UNAVAILABLE]: 2 };

// Pre-indexed O(1) lookup tables built once at module load (avoids O(M) scans & Set allocations per call).
const CRITICAL_ACTIONS_INDEX = new Map(
  Object.entries(DEGRADATION_MATRIX).map(([service, cfg]) => [service, new Set(cfg.criticalActions || [])]),
);
const OPERATIONS_INDEX = new Map(
  Object.entries(DEGRADATION_MATRIX).map(([service, cfg]) => [
    service,
    Object.freeze([...new Set([...Object.keys(cfg.operations || {}), ...(cfg.criticalActions || [])])]),
  ]),
);

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const TERMINAL_HTTP_STATUSES = new Set([400, 401, 403, 404, 409, 422]);
const TRANSIENT_NET_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE']);

/** Typed error for authorization violations that must never be masked by fallbacks. */
export class DependencyFallbackAuthError extends Error {
  constructor(message, { code = 'FALLBACK_FORBIDDEN', status = 403 } = {}) {
    super(message);
    this.name = 'DependencyFallbackAuthError';
    this.code = code;
    this.status = status;
    this.isAuthBoundaryError = true;
  }
}

/**
 * Classifies an error from an external dependency (HTTP, network, or Stellar
 * Soroban RPC `sendTransaction` / Horizon) in O(1) time.
 *
 * Stellar RPC rules (developers.stellar.org):
 * - `TRY_AGAIN_LATER` -> retryable with exponential backoff
 * - `PENDING` / `DUPLICATE` -> NEVER retry submission; poll `getTransaction` instead
 * - `ERROR` -> terminal validation/footprint error; non-retryable
 */
export function classifyDependencyError(error) {
  if (!error) return { retryable: false, category: 'unknown', pollInstead: false };
  if (error.isAuthBoundaryError || error.status === 401 || error.status === 403) {
    return { retryable: false, category: 'authorization', pollInstead: false };
  }

  const rpcStatus = String(error.rpcStatus || error.txStatus || '').toUpperCase();
  if (rpcStatus === 'TRY_AGAIN_LATER') {
    return { retryable: true, category: 'stellar_try_again_later', pollInstead: false };
  }
  if (rpcStatus === 'PENDING' || rpcStatus === 'DUPLICATE') {
    return { retryable: false, category: `stellar_${rpcStatus.toLowerCase()}`, pollInstead: true };
  }
  if (rpcStatus === 'ERROR') {
    return { retryable: false, category: 'stellar_terminal_error', pollInstead: false };
  }

  const httpStatus = Number(error?.response?.status ?? error?.status);
  if (Number.isFinite(httpStatus)) {
    if (TERMINAL_HTTP_STATUSES.has(httpStatus)) {
      return { retryable: false, category: `http_${httpStatus}`, pollInstead: false };
    }
    if (TRANSIENT_HTTP_STATUSES.has(httpStatus)) {
      return { retryable: true, category: `http_${httpStatus}`, pollInstead: false };
    }
  }

  const code = String(error.code || '').toUpperCase();
  if (TRANSIENT_NET_CODES.has(code)) {
    return { retryable: true, category: `network_${code.toLowerCase()}`, pollInstead: false };
  }

  // Default for unclassified runtime errors inside a retryable degraded decision:
  // allow retry unless explicitly marked non-retryable.
  if (error.retryable === false) {
    return { retryable: false, category: 'non_retryable', pollInstead: false };
  }
  return { retryable: true, category: 'transient', pollInstead: false };
}

/**
 * O(1) time, O(1) space per-dependency circuit breaker for outage fast-fail
 * and half-open probe recovery.
 */
export function createOutageCircuit({
  failureThreshold = 3,
  recoveryWindowMs = 30_000,
  successThreshold = 1,
  now = () => Date.now(),
} = {}) {
  let state = 'closed';
  let consecutiveFailures = 0;
  let consecutiveSuccesses = 0;
  let openedAt = null;
  let probeInFlight = false;

  return {
    get state() { return state; },
    get consecutiveFailures() { return consecutiveFailures; },
    canExecute() {
      if (state === 'closed') return true;
      if (state === 'open') {
        if (openedAt !== null && now() - openedAt >= recoveryWindowMs && !probeInFlight) {
          state = 'half_open';
          probeInFlight = true;
          return true;
        }
        return false;
      }
      return false;
    },
    recordSuccess() {
      consecutiveFailures = 0;
      if (state === 'half_open') {
        consecutiveSuccesses += 1;
        probeInFlight = false;
        if (consecutiveSuccesses >= successThreshold) {
          state = 'closed';
          consecutiveSuccesses = 0;
          openedAt = null;
        }
      }
    },
    recordFailure() {
      consecutiveSuccesses = 0;
      if (state === 'half_open') {
        probeInFlight = false;
        state = 'open';
        openedAt = now();
        return;
      }
      consecutiveFailures += 1;
      if (state === 'closed' && consecutiveFailures >= failureThreshold) {
        state = 'open';
        openedAt = now();
      }
    },
    reset() {
      state = 'closed';
      consecutiveFailures = 0;
      consecutiveSuccesses = 0;
      openedAt = null;
      probeInFlight = false;
    },
  };
}

function toServiceState(status) {
  switch (status) {
    case DEPENDENCY_STATUS.HEALTHY:
      return { state: SERVICE_STATE.HEALTHY, misconfigured: false };
    case DEPENDENCY_STATUS.DEGRADED:
      return { state: SERVICE_STATE.DEGRADED, misconfigured: false };
    case DEPENDENCY_STATUS.MISCONFIGURED:
      return { state: SERVICE_STATE.UNAVAILABLE, misconfigured: true };
    case DEPENDENCY_STATUS.UNAVAILABLE:
    default:
      // Unknown statuses fail closed.
      return { state: SERVICE_STATE.UNAVAILABLE, misconfigured: false };
  }
}

/**
 * Reduces a dependency health report to one state per matrix service.
 * Services the report does not cover (webhooks) are reported as
 * `observed: false` and assumed healthy; they have their own circuit breaker.
 */
export function deriveServiceStates(report) {
  const states = {};
  for (const name of Object.keys(DEGRADATION_MATRIX)) {
    states[name] = { state: SERVICE_STATE.HEALTHY, misconfigured: false, observed: false, sources: [] };
  }
  for (const [dependency, check] of Object.entries(report?.dependencies || {})) {
    const service = HEALTH_TO_MATRIX[dependency];
    if (!service) continue;
    const next = toServiceState(check?.status);
    const current = states[service];
    current.observed = true;
    current.sources.push(dependency);
    if (SEVERITY[next.state] > SEVERITY[current.state]) current.state = next.state;
    current.misconfigured = current.misconfigured || next.misconfigured;
  }
  return states;
}

function operationsFor(service) {
  return OPERATIONS_INDEX.get(service) || [];
}

/**
 * Decision for one service/operation under a given derived state.
 * O(1) time and O(1) space using pre-indexed critical-action lookup.
 */
export function decideOperation(service, operation, serviceState) {
  const config = DEGRADATION_MATRIX[service];
  if (!config) {
    return { service, operation, action: FALLBACK_ACTION.BLOCK, retryable: false, reason: 'unknown_service' };
  }
  const { state, misconfigured = false } = serviceState || { state: SERVICE_STATE.HEALTHY };
  const policy = getDegradationPolicy(service, operation, state);
  const critical = CRITICAL_ACTIONS_INDEX.get(service)?.has(operation) ?? false;
  const impaired = state !== SERVICE_STATE.HEALTHY;
  return {
    service,
    operation,
    tier: config.tier,
    critical,
    state,
    action: policy.action,
    httpStatus: policy.httpStatus,
    clientAction: policy.clientAction,
    userMessage: policy.userMessage,
    // A config error does not heal by waiting.
    retryable: impaired && !misconfigured && policy.action !== FALLBACK_ACTION.ALLOW,
    retryAfterSeconds: impaired && !misconfigured ? policy.retryAfterSeconds : null,
    reason: misconfigured ? 'misconfigured' : `service_${state}`,
  };
}

/**
 * Full matrix for a health report: one row per service, one decision per
 * operation. Suitable for docs, dashboards, and the CLI.
 */
export function buildDegradationMatrix(report) {
  const states = deriveServiceStates(report);
  return Object.keys(DEGRADATION_MATRIX).map((service) => ({
    service,
    tier: DEGRADATION_MATRIX[service].tier,
    state: states[service].state,
    observed: states[service].observed,
    misconfigured: states[service].misconfigured,
    sources: states[service].sources,
    operations: operationsFor(service).map((op) => decideOperation(service, op, states[service])),
  }));
}

/**
 * Applies an operator override to a decision.
 *
 * @param {object} decision  from decideOperation
 * @param {object} options
 * @param {object} options.actor      { id, role }
 * @param {object} options.override   { action, reason, expiresAt }
 * @param {Date}   [options.now]
 * @returns {{ decision: object, applied: boolean, audit: object|null, error: string|null }}
 */
export function applyOperatorOverride(decision, { actor, override, now = new Date() } = {}) {
  const refuse = (error) => ({ decision, applied: false, audit: null, error });
  if (!override) return { decision, applied: false, audit: null, error: null };
  if (!hasPermission(actor, OVERRIDE_PERMISSION)) return refuse('forbidden: operator override requires an admin');
  if (!Object.values(FALLBACK_ACTION).includes(override.action)) return refuse('invalid override action');
  if (!override.reason || String(override.reason).trim().length < 10) return refuse('override reason must be at least 10 characters');

  const expiresAt = new Date(override.expiresAt);
  const remaining = expiresAt.getTime() - now.getTime();
  if (Number.isNaN(remaining) || remaining <= 0) return refuse('override has expired or has no valid expiresAt');
  if (remaining > MAX_OVERRIDE_MS) return refuse('override may last at most 4 hours');

  const tightening = override.action === FALLBACK_ACTION.BLOCK;
  if (!tightening) {
    if (decision.critical && decision.action === FALLBACK_ACTION.BLOCK) {
      return refuse('critical operations blocked by the matrix cannot be relaxed');
    }
    if (decision.tier === DEPENDENCY_TIER.TIER_1_CRITICAL && override.action === FALLBACK_ACTION.ALLOW && decision.state === SERVICE_STATE.UNAVAILABLE) {
      return refuse('tier 1 dependencies that are unavailable cannot be overridden to allow');
    }
  }

  const audit = {
    actor: String(actor.id || 'unknown'),
    service: decision.service,
    operation: decision.operation,
    from: decision.action,
    to: override.action,
    reason: String(override.reason).slice(0, 500),
    expiresAt: expiresAt.toISOString(),
    appliedAt: now.toISOString(),
  };
  return {
    decision: { ...decision, action: override.action, reason: 'operator_override', retryable: tightening ? false : decision.retryable },
    applied: true,
    audit,
    error: null,
  };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `handler` under a decision with authorization-first enforcement,
 * circuit-breaker fast-fail, Stellar/HTTP error classification, capped backoff,
 * and non-critical fallback recovery.
 *
 *   Authorization -> enforced FIRST (401/403 throws immediately, never masked)
 *   BLOCK  -> handler is not called, user-safe 503-style body returned
 *   QUEUE  -> `onQueue` is called (if given), queued body returned
 *   ALLOW / DEGRADE -> handler runs; transient failures are retried up to `attempts`
 *                      only when both the decision and error are retryable; non-critical
 *                      exhaustion invokes `onFallback` if provided, otherwise returns
 *                      the matrix's user-safe degraded response. Raw errors never leak.
 */
export async function runWithFallback(
  decision,
  handler,
  {
    attempts = 3,
    baseDelayMs = 200,
    maxDelayMs = 10_000,
    jitter = false,
    sleep = defaultSleep,
    onQueue,
    onFallback,
    circuit = null,
    actor = undefined,
    requiredPermission = null,
    authorize = null,
  } = {},
) {
  // Authorization Boundary Invariant: reject unauthorized callers BEFORE touching dependency or fallback state.
  if (requiredPermission !== null || typeof authorize === 'function') {
    if (!actor) {
      throw new DependencyFallbackAuthError('Authentication required.', {
        code: 'FALLBACK_UNAUTHENTICATED',
        status: 401,
      });
    }
    const allowed = typeof authorize === 'function'
      ? authorize(actor, requiredPermission) === true
      : hasPermission(actor, requiredPermission);
    if (!allowed) {
      throw new DependencyFallbackAuthError(`Missing required permission: ${requiredPermission || 'operation'}`, {
        code: 'FALLBACK_FORBIDDEN',
        status: 403,
      });
    }
  }

  const fallbackResponse = (state, rawError) =>
    createDegradedApiResponse(decision.service, decision.operation, { state, rawError }).body;

  const invokeFallbackOrDegraded = async (state, rawError, attemptCount, extra = {}) => {
    if (!decision.critical && typeof onFallback === 'function') {
      const data = await onFallback({ decision, lastError: rawError });
      return {
        ...fallbackResponse(state, rawError),
        ok: true,
        degraded: true,
        fromFallback: true,
        result: data,
        attempts: attemptCount,
        ...extra,
      };
    }
    return { ...fallbackResponse(state, rawError), ok: false, attempts: attemptCount, ...extra };
  };

  if (decision.action === FALLBACK_ACTION.BLOCK) {
    return { ...fallbackResponse(SERVICE_STATE.UNAVAILABLE), ok: false, attempts: 0 };
  }
  if (decision.action === FALLBACK_ACTION.QUEUE) {
    if (onQueue) await onQueue();
    return { ...fallbackResponse(SERVICE_STATE.DEGRADED), attempts: 0 };
  }

  // Fast-fail if per-dependency circuit is open.
  if (circuit && !circuit.canExecute()) {
    return invokeFallbackOrDegraded(SERVICE_STATE.UNAVAILABLE, new Error('circuit_open'), 0, { circuitOpen: true });
  }

  const max = decision.retryable ? Math.max(1, Math.floor(attempts)) : 1;
  let lastError = null;
  let lastClassification = null;
  let executedAttempts = 0;

  for (let attempt = 1; attempt <= max; attempt += 1) {
    executedAttempts = attempt;
    try {
      const result = await handler(attempt);
      if (circuit) circuit.recordSuccess();
      return { ok: true, result, degraded: decision.action === FALLBACK_ACTION.DEGRADE, attempts: attempt };
    } catch (error) {
      lastError = error;
      lastClassification = classifyDependencyError(error);

      // Never mask or retry authorization boundary errors.
      if (lastClassification.category === 'authorization') {
        throw error;
      }

      if (circuit && lastClassification.retryable) circuit.recordFailure();

      // Stellar PENDING/DUPLICATE or terminal 4xx errors must NOT be retried.
      if (!lastClassification.retryable) {
        break;
      }

      if (attempt < max) {
        const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        const delay = jitter ? Math.floor(expDelay * (0.5 + Math.random() * 0.5)) : expDelay;
        await sleep(delay);
      }
    }
  }

  if (lastClassification?.pollInstead) {
    return {
      ...fallbackResponse(SERVICE_STATE.DEGRADED, lastError),
      ok: false,
      attempts: executedAttempts,
      pollRequired: true,
      errorCategory: lastClassification.category,
    };
  }

  return invokeFallbackOrDegraded(SERVICE_STATE.DEGRADED, lastError, executedAttempts, {
    ...(lastClassification ? { errorCategory: lastClassification.category } : {}),
  });
}
