/**
 * Retry classification for third-party failures (Issue #1280).
 *
 * Every outbound call EduVault makes (Stellar Horizon / Soroban RPC, Pinata /
 * IPFS, Vercel Blob, SMTP, creator webhooks) can fail in ways that need very
 * different recovery. Until now each caller hand-rolled its own
 * `isTransientError` heuristic, which drifted: some treated 500 as transient,
 * some did not; none distinguished "the provider rejected our credentials"
 * from "the provider is down"; and none knew whether the request had been
 * *sent* — the difference between a safe retry and a double payment.
 *
 * This module gives one answer to "may I retry this, and how?":
 *
 *   category           retryable  meaning
 *   -----------------  ---------  ---------------------------------------------
 *   transient          yes        provider unavailable / connection never made
 *   rate_limited       yes        provider throttled us; honour Retry-After
 *   timeout            yes*       no answer in time, idempotent operation only
 *   ambiguous          NO         request may have been applied (non-idempotent
 *                                 timeout / reset / 5xx) — reconcile first
 *   credentials        NO         provider rejected *our* credentials (401/403)
 *   permanent          NO         definitive 4xx; the same request fails again
 *   unknown            NO         not recognisably a provider failure (a bug)
 *
 *   * a timeout on a non-idempotent operation is reported as `ambiguous`.
 *
 * Classification is pure and synchronous. `executeWithRetry` layers bounded,
 * jittered retries on top and throws a `ThirdPartyFailureError` whose
 * `retryable` flag is honoured unchanged by the existing side-effect
 * dispatcher and outbox (`error.retryable === false` → dead-letter).
 *
 * Authorization: overriding an `ambiguous` outcome (declaring "it was / was
 * not applied, retry is now safe") is an operator action that needs the
 * `operations:retry_override` permission and reconciliation evidence — see
 * `authorizeAmbiguousRetry`. Internal diagnostic fields are only exposed to
 * actors holding `operations:read` — see `describeClassification`.
 */

import { hasPermission } from "../auth/permissions.js";
import { AppError } from "../errors/AppError.js";

export const RETRY_CATEGORY = Object.freeze({
  TRANSIENT: "transient",
  RATE_LIMITED: "rate_limited",
  TIMEOUT: "timeout",
  AMBIGUOUS: "ambiguous",
  CREDENTIALS: "credentials",
  PERMANENT: "permanent",
  UNKNOWN: "unknown",
});

export const RETRY_OVERRIDE_PERMISSION = "operations:retry_override";
export const RETRY_DIAGNOSTICS_PERMISSION = "operations:read";

export const DEFAULT_RETRY_POLICY = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 200,
  maxDelayMs: 10_000,
  // Total time we are willing to sleep across all retries of one call. A
  // Retry-After beyond this budget stops in-request retries; the error stays
  // `retryable` so a queue can schedule it later.
  maxTotalDelayMs: 30_000,
});

// Connection never established: the provider cannot have acted on the
// request, so a retry is safe even for non-idempotent operations.
const PRE_SEND_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED", // TLS handshake failed before any request bytes
]);

// Connection dropped or stalled mid-request: the provider may or may not have
// acted. Safe only when the operation is idempotent.
const IN_FLIGHT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

// The provider explicitly refused to process the request — safe to retry.
const REFUSED_STATUSES = new Set([429, 503]);
// The provider (or a gateway in front of it) failed while processing — the
// request may have been applied.
const PROCESSING_FAILURE_STATUSES = new Set([500, 502, 504, 520, 522, 524]);
const CREDENTIAL_STATUSES = new Set([401, 403, 407]);
const TIMEOUT_STATUSES = new Set([408]);

// Provider codes that mean "definitively not applied, rebuild and retry"
// (Stellar Horizon `result_codes.transaction`).
const DEFINITIVE_REJECTION_CODES = new Set(["tx_bad_seq", "tx_too_late", "tx_insufficient_fee"]);

const STABLE_CODE_BY_FAMILY = Object.freeze({
  blockchain: "BLOCKCHAIN_RPC_UNAVAILABLE",
  storage: "STORAGE_UNAVAILABLE",
  default: "SERVICE_UNAVAILABLE",
});

const PROVIDER_FAMILY = Object.freeze({
  stellar: "blockchain",
  horizon: "blockchain",
  soroban: "blockchain",
  pinata: "storage",
  ipfs: "storage",
  blob: "storage",
  storage: "storage",
});

function providerFamily(provider) {
  if (!provider) return "default";
  return PROVIDER_FAMILY[String(provider).toLowerCase()] || "default";
}

/** Reads an HTTP status from the error shapes our clients produce. */
export function extractStatus(error) {
  const candidates = [error?.response?.status, error?.status, error?.statusCode, error?.response?.statusCode];
  for (const value of candidates) {
    const n = Number(value);
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  }
  return null;
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return Array.isArray(value) ? value[0] : value;
  }
  return null;
}

/**
 * Parses Retry-After (delta-seconds or HTTP-date) into milliseconds.
 * Returns null when absent or unparseable. Never negative.
 */
export function parseRetryAfter(value, { now = Date.now() } = {}) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : null;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

function extractRetryAfterMs(error, now) {
  if (typeof error?.retryAfterMs === "number" && error.retryAfterMs >= 0) return error.retryAfterMs;
  const header =
    readHeader(error?.response?.headers, "retry-after") ?? readHeader(error?.headers, "retry-after") ?? error?.retryAfter;
  return parseRetryAfter(header, { now });
}

function extractProviderCode(error) {
  return (
    error?.response?.data?.extras?.result_codes?.transaction ??
    error?.response?.data?.code ??
    error?.providerCode ??
    null
  );
}

function isTimeoutError(error) {
  if (error?.name === "TimeoutError") return true;
  if (TIMEOUT_CODES.has(error?.code)) return true;
  // AbortSignal.timeout() rejects with TimeoutError; a bare AbortError is a
  // caller-initiated cancel, which we treat as a timeout for classification.
  if (error?.name === "AbortError") return true;
  return /\btim(ed|e)\s?out\b|\btimeout\b/i.test(String(error?.message || ""));
}

function looksLikeNetworkFailure(error) {
  // Legacy heuristic kept for parity with the Horizon client's previous
  // `isTransientError` (message mentions "network" / "socket").
  return /\b(network|socket)\b/i.test(String(error?.message || "")) || error?.name === "FetchError";
}

function result(category, { retryable, requiresReconciliation = false, reason, stableCode, status, errorCode, retryAfterMs, provider, operation, idempotent }) {
  return Object.freeze({
    category,
    retryable,
    requiresReconciliation,
    reason,
    stableCode,
    status: status ?? null,
    errorCode: errorCode ?? null,
    retryAfterMs: retryAfterMs ?? null,
    provider: provider ?? null,
    operation: operation ?? null,
    idempotent,
  });
}

/**
 * Classifies a failure from a third-party call.
 *
 * @param {unknown} error - whatever the provider client threw
 * @param {object} [context]
 * @param {string} [context.provider] - e.g. "horizon", "pinata", "smtp"
 * @param {string} [context.operation] - e.g. "submitTransaction"
 * @param {boolean} [context.idempotent=false] - true when repeating the call
 *   cannot duplicate its effect (reads, PUT-by-id, resubmitting the *same*
 *   signed Stellar envelope). Defaults to false: unknown means unsafe.
 * @param {number} [context.now] - epoch ms, for Retry-After dates (tests)
 */
export function classifyThirdPartyFailure(error, { provider = null, operation = null, idempotent = false, now = Date.now() } = {}) {
  const status = extractStatus(error);
  const errorCode = typeof error?.code === "string" ? error.code : null;
  const providerCode = extractProviderCode(error);
  const familyCode = STABLE_CODE_BY_FAMILY[providerFamily(provider)];
  const base = { status, errorCode: providerCode ?? errorCode, provider, operation, idempotent };

  // 0. Already classified (e.g. re-thrown through another wrapper).
  if (error instanceof ThirdPartyFailureError) return error.classification;

  // 1. Our own AppErrors carry an authoritative retryable flag. Checked before
  //    the HTTP status: an AppError's `status` is *our* response status, not
  //    the provider's.
  if (error?.name === "AppError" && typeof error?.retryable === "boolean") {
    return result(error.retryable ? RETRY_CATEGORY.TRANSIENT : RETRY_CATEGORY.PERMANENT, { ...base, status: null, retryable: error.retryable, reason: "app_error", stableCode: error.code });
  }

  // 2. An explicit "never retry" from lower layers always wins
  //    (PermanentSideEffectError, ...).
  if (error?.retryable === false) {
    return result(RETRY_CATEGORY.PERMANENT, { ...base, retryable: false, reason: "explicitly_non_retryable", stableCode: "UPSTREAM_REQUEST_REJECTED" });
  }

  // 3. Provider says this exact request was definitively not applied.
  if (providerCode && DEFINITIVE_REJECTION_CODES.has(providerCode)) {
    return result(RETRY_CATEGORY.TRANSIENT, { ...base, retryable: true, reason: "definitive_rejection_rebuild", stableCode: familyCode });
  }

  // 4. HTTP status, when we got one.
  if (status !== null) {
    if (status === 429) {
      return result(RETRY_CATEGORY.RATE_LIMITED, { ...base, retryable: true, reason: "provider_rate_limited", stableCode: familyCode, retryAfterMs: extractRetryAfterMs(error, now) });
    }
    if (REFUSED_STATUSES.has(status)) {
      return result(RETRY_CATEGORY.TRANSIENT, { ...base, retryable: true, reason: "provider_unavailable", stableCode: familyCode, retryAfterMs: extractRetryAfterMs(error, now) });
    }
    if (CREDENTIAL_STATUSES.has(status)) {
      return result(RETRY_CATEGORY.CREDENTIALS, { ...base, retryable: false, reason: "provider_rejected_credentials", stableCode: "UPSTREAM_CREDENTIALS_REJECTED" });
    }
    if (TIMEOUT_STATUSES.has(status) || PROCESSING_FAILURE_STATUSES.has(status)) {
      if (idempotent) {
        return result(status === 408 || status === 504 ? RETRY_CATEGORY.TIMEOUT : RETRY_CATEGORY.TRANSIENT, { ...base, retryable: true, reason: "provider_processing_failure", stableCode: familyCode });
      }
      return result(RETRY_CATEGORY.AMBIGUOUS, { ...base, retryable: false, requiresReconciliation: true, reason: "non_idempotent_processing_failure", stableCode: "UPSTREAM_OUTCOME_UNKNOWN" });
    }
    if (status >= 500) {
      // Other 5xx (501, 505, ...) are configuration/protocol problems.
      return result(RETRY_CATEGORY.PERMANENT, { ...base, retryable: false, reason: "provider_unsupported", stableCode: "UPSTREAM_REQUEST_REJECTED" });
    }
    if (status >= 400) {
      return result(RETRY_CATEGORY.PERMANENT, { ...base, retryable: false, reason: "provider_rejected_request", stableCode: "UPSTREAM_REQUEST_REJECTED" });
    }
  }

  // 5. Network-level failures (no HTTP status).
  if (errorCode && PRE_SEND_NETWORK_CODES.has(errorCode)) {
    return result(RETRY_CATEGORY.TRANSIENT, { ...base, retryable: true, reason: "connection_not_established", stableCode: familyCode });
  }
  if (isTimeoutError(error)) {
    if (idempotent) {
      return result(RETRY_CATEGORY.TIMEOUT, { ...base, retryable: true, reason: "timeout", stableCode: familyCode });
    }
    return result(RETRY_CATEGORY.AMBIGUOUS, { ...base, retryable: false, requiresReconciliation: true, reason: "non_idempotent_timeout", stableCode: "UPSTREAM_OUTCOME_UNKNOWN" });
  }
  if ((errorCode && IN_FLIGHT_NETWORK_CODES.has(errorCode)) || looksLikeNetworkFailure(error)) {
    if (idempotent) {
      return result(RETRY_CATEGORY.TRANSIENT, { ...base, retryable: true, reason: "connection_dropped", stableCode: familyCode });
    }
    return result(RETRY_CATEGORY.AMBIGUOUS, { ...base, retryable: false, requiresReconciliation: true, reason: "non_idempotent_connection_dropped", stableCode: "UPSTREAM_OUTCOME_UNKNOWN" });
  }

  // 6. Anything else (TypeError, assertion, unrecognised shape) is not a
  //    provider failure we understand — retrying a bug does not fix it.
  return result(RETRY_CATEGORY.UNKNOWN, { ...base, retryable: false, reason: "unrecognised_failure", stableCode: "INTERNAL" });
}

/**
 * Error thrown by `executeWithRetry` once retries are exhausted or the
 * failure is classified as non-retryable. `code`/`status`/`retryable` follow
 * the AppError shape so existing renderers and the side-effect dispatcher
 * handle it without changes; the raw provider error is kept as `cause`.
 */
export class ThirdPartyFailureError extends Error {
  constructor(classification, { attempts = [], cause } = {}) {
    super(`Third-party call failed (${classification.provider || "provider"}/${classification.operation || "call"}): ${classification.category}`);
    this.name = "ThirdPartyFailureError";
    this.classification = classification;
    this.code = classification.stableCode;
    this.status = 502;
    this.retryable = classification.retryable;
    this.requiresReconciliation = classification.requiresReconciliation;
    this.attempts = attempts;
    if (cause !== undefined) this.cause = cause;
  }

  /** User-safe AppError for API responses (never leaks provider messages). */
  toAppError() {
    return new AppError(this.code, { details: { category: this.classification.category }, cause: this });
  }
}

/**
 * Full-jitter exponential backoff, floored by the provider's Retry-After.
 * `attempt` is the number of the attempt that just failed (1-based).
 */
export function computeRetryDelay(attempt, { baseDelayMs = DEFAULT_RETRY_POLICY.baseDelayMs, maxDelayMs = DEFAULT_RETRY_POLICY.maxDelayMs, retryAfterMs = null, random = Math.random } = {}) {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.floor(random() * ceiling);
  return retryAfterMs !== null && retryAfterMs !== undefined ? Math.max(retryAfterMs, jittered) : jittered;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn(attemptNumber)` and retries only failures classified retryable,
 * with bounded attempts and a total-delay budget.
 *
 * @returns {Promise<*>} whatever `fn` resolves with
 * @throws {ThirdPartyFailureError}
 */
export async function executeWithRetry(fn, {
  provider = null,
  operation = null,
  idempotent = false,
  maxAttempts = DEFAULT_RETRY_POLICY.maxAttempts,
  baseDelayMs = DEFAULT_RETRY_POLICY.baseDelayMs,
  maxDelayMs = DEFAULT_RETRY_POLICY.maxDelayMs,
  maxTotalDelayMs = DEFAULT_RETRY_POLICY.maxTotalDelayMs,
  sleep = defaultSleep,
  random = Math.random,
  now = () => Date.now(),
  onRetry = null,
  classify = classifyThirdPartyFailure,
} = {}) {
  if (typeof fn !== "function") throw new TypeError("executeWithRetry requires a function");
  const limit = Math.max(1, Math.floor(maxAttempts));
  const attempts = [];
  let sleptMs = 0;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      const classification = classify(error, { provider, operation, idempotent, now: now() });
      attempts.push({ attempt, category: classification.category, status: classification.status, errorCode: classification.errorCode });

      if (!classification.retryable || attempt >= limit) {
        throw new ThirdPartyFailureError(classification, { attempts, cause: error });
      }

      const delayMs = computeRetryDelay(attempt, { baseDelayMs, maxDelayMs, retryAfterMs: classification.retryAfterMs, random });
      if (sleptMs + delayMs > maxTotalDelayMs) {
        // Out of in-request budget; stays retryable so a queue can reschedule.
        throw new ThirdPartyFailureError(Object.freeze({ ...classification, reason: "retry_budget_exhausted" }), { attempts, cause: error });
      }
      if (typeof onRetry === "function") {
        try {
          onRetry({ attempt, delayMs, classification });
        } catch {
          // Observability hooks must never change retry behaviour.
        }
      }
      sleptMs += delayMs;
      await sleep(delayMs);
    }
  }
}

/**
 * Projects a classification for an audience. Everyone sees the stable code,
 * category and retry guidance; provider status/codes and the internal reason
 * are only shown to actors with `operations:read`.
 */
export function describeClassification(classification, { actor = null } = {}) {
  const pub = {
    category: classification.category,
    retryable: classification.retryable,
    requiresReconciliation: classification.requiresReconciliation,
    code: classification.stableCode,
    retryAfterMs: classification.retryAfterMs,
  };
  if (!hasPermission(actor, RETRY_DIAGNOSTICS_PERMISSION)) return pub;
  return {
    ...pub,
    reason: classification.reason,
    provider: classification.provider,
    operation: classification.operation,
    status: classification.status,
    errorCode: classification.errorCode,
    idempotent: classification.idempotent,
  };
}

export const RECONCILIATION_OUTCOMES = Object.freeze({
  APPLIED: "applied",
  NOT_APPLIED: "not_applied",
});

/**
 * Authorizes an operator to override an ambiguous (outcome-unknown) failure.
 *
 * Requirements, checked in order:
 *   1. an authenticated actor                         → AUTH_UNAUTHENTICATED
 *   2. `operations:retry_override` (or custom check)  → AUTH_FORBIDDEN
 *   3. the failure actually is ambiguous              → CONFLICT_STATE
 *   4. reconciliation evidence: an outcome of
 *      "applied" | "not_applied" plus an evidenceRef  → VALIDATION_FIELD
 *
 * Returns an audit-ready decision record; it does not mutate anything.
 */
export async function authorizeAmbiguousRetry({ actor = null, classification, reconciliation = null, authorize = null, clock = () => new Date() } = {}) {
  if (!actor) throw new AppError("AUTH_UNAUTHENTICATED");
  const allowed = typeof authorize === "function" ? (await authorize(actor)) === true : hasPermission(actor, RETRY_OVERRIDE_PERMISSION);
  if (!allowed) throw new AppError("AUTH_FORBIDDEN", { details: { permission: RETRY_OVERRIDE_PERMISSION } });

  if (!classification?.requiresReconciliation) {
    throw new AppError("CONFLICT_STATE", { message: "Only outcome-unknown failures can be overridden." });
  }
  const outcome = reconciliation?.outcome;
  if (!Object.values(RECONCILIATION_OUTCOMES).includes(outcome)) {
    throw new AppError("VALIDATION_FIELD", { details: { field: "reconciliation.outcome" } });
  }
  const evidenceRef = typeof reconciliation?.evidenceRef === "string" ? reconciliation.evidenceRef.trim().slice(0, 500) : "";
  if (!evidenceRef) {
    throw new AppError("VALIDATION_FIELD", { details: { field: "reconciliation.evidenceRef" } });
  }

  return Object.freeze({
    approved: true,
    outcome,
    evidenceRef,
    // "not_applied" → safe to execute again; "applied" → record the result,
    // never execute again.
    retryAllowed: outcome === RECONCILIATION_OUTCOMES.NOT_APPLIED,
    actorId: actor.id ?? actor.sub ?? actor.walletAddress ?? null,
    decidedAt: clock(),
  });
}
