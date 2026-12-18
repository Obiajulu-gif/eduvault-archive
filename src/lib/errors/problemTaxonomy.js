/**
 * Structured problem-details (RFC 9457) error taxonomy (#1292).
 *
 * Every error belongs to exactly one category; the category fixes the HTTP
 * status, `type` URI and whether a client may retry. Unknown categories fall
 * back to `internal` so a response is always well-formed.
 */
export const ProblemCategory = Object.freeze({
  VALIDATION: "validation",
  AUTHENTICATION: "authentication",
  AUTHORIZATION: "authorization",
  NOT_FOUND: "not_found",
  CONFLICT: "conflict",
  RATE_LIMITED: "rate_limited",
  UNAVAILABLE: "unavailable",
  INTERNAL: "internal",
});

const TYPE_BASE = "https://eduvault.example/problems/";

export const PROBLEM_TAXONOMY = Object.freeze({
  validation: { status: 400, title: "Invalid request", retryable: false },
  authentication: { status: 401, title: "Authentication required", retryable: false },
  authorization: { status: 403, title: "Not permitted", retryable: false },
  not_found: { status: 404, title: "Resource not found", retryable: false },
  conflict: { status: 409, title: "Conflict", retryable: false },
  rate_limited: { status: 429, title: "Too many requests", retryable: true },
  unavailable: { status: 503, title: "Service unavailable", retryable: true },
  internal: { status: 500, title: "Internal error", retryable: false },
});

export function toProblemDetails(category, { detail, instance, code, extensions = {} } = {}) {
  const key = Object.hasOwn(PROBLEM_TAXONOMY, category) ? category : ProblemCategory.INTERNAL;
  const entry = PROBLEM_TAXONOMY[key];
  const body = {
    type: `${TYPE_BASE}${key.replace(/_/g, "-")}`,
    title: entry.title,
    status: entry.status,
    retryable: entry.retryable,
    ...extensions,
  };
  // 5xx details can leak internals: callers get a generic message instead.
  if (detail && entry.status < 500) body.detail = detail;
  if (instance) body.instance = instance;
  if (code) body.code = code;
  return body;
}
