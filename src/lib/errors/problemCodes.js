/**
 * Stable problem-details error codes (#1261).
 *
 * Codes are part of the public API: they are `EV-<AREA>-<NNN>`, never reused,
 * and never renamed. A retired code stays in the registry as `deprecated` so
 * its number cannot be handed out again.
 */
const CODE_FORMAT = /^EV-[A-Z]{2,8}-\d{3}$/;

export const PROBLEM_CODES = Object.freeze({
  "EV-AUTH-001": { status: 401, title: "Authentication required" },
  "EV-AUTH-002": { status: 403, title: "Permission denied" },
  "EV-VAL-001": { status: 400, title: "Invalid request body" },
  "EV-VAL-002": { status: 422, title: "Field validation failed" },
  "EV-RES-001": { status: 404, title: "Resource not found" },
  "EV-RES-002": { status: 409, title: "Resource conflict" },
  "EV-RATE-001": { status: 429, title: "Rate limit exceeded" },
  "EV-SYS-001": { status: 500, title: "Internal error" },
  "EV-SYS-002": { status: 503, title: "Dependency unavailable" },
});

export const DEPRECATED_CODES = Object.freeze([]);

export function isKnownCode(code) {
  return Object.hasOwn(PROBLEM_CODES, code);
}

/** Resolve a code, degrading to the generic system error for unknown input. */
export function resolveProblemCode(code) {
  const known = isKnownCode(code) ? code : "EV-SYS-001";
  return { code: known, ...PROBLEM_CODES[known] };
}

/** Returns a list of registry problems; empty means the registry is healthy. */
export function validateRegistry(registry = PROBLEM_CODES, deprecated = DEPRECATED_CODES) {
  const problems = [];
  const numbers = new Map();
  for (const code of Object.keys(registry)) {
    if (!CODE_FORMAT.test(code)) problems.push(`${code}: bad format`);
    if (deprecated.includes(code)) problems.push(`${code}: deprecated code reused`);
    const n = numbers.get(code);
    if (n) problems.push(`${code}: duplicate`);
    numbers.set(code, true);
  }
  return problems;
}
