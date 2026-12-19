/**
 * Graceful degraded mode for unavailable services (#1289).
 *
 * `runWithDegradation` runs a service call. When the call fails (or times out)
 * and a fallback exists, the caller gets the fallback value flagged as
 * degraded instead of an error. Authorization failures are never masked, and
 * critical services (no fallback) still fail loudly so no write is faked.
 *
 * Recovery: a service that tripped the gate is retried after `retryAfterMs`;
 * a single success closes the gate again.
 */
export const DEGRADED = Object.freeze({ OK: "ok", DEGRADED: "degraded" });

export class AuthorizationError extends Error {}

export function createDegradedModeGate({ now = Date.now, retryAfterMs = 30_000 } = {}) {
  const openUntil = new Map();

  async function runWithDegradation(service, call, { fallback, timeoutMs = 0 } = {}) {
    const hasFallback = typeof fallback === "function";
    if (hasFallback && (openUntil.get(service) ?? 0) > now()) {
      return { status: DEGRADED.DEGRADED, value: await fallback(), service, skippedCall: true };
    }
    try {
      const value = await withTimeout(call(), timeoutMs);
      openUntil.delete(service);
      return { status: DEGRADED.OK, value, service };
    } catch (err) {
      if (err instanceof AuthorizationError) throw err;
      if (!hasFallback) throw err;
      openUntil.set(service, now() + retryAfterMs);
      return { status: DEGRADED.DEGRADED, value: await fallback(err), service, error: err };
    }
  }

  return { runWithDegradation, isDegraded: (service) => (openUntil.get(service) ?? 0) > now() };
}

function withTimeout(promise, ms) {
  if (!ms) return Promise.resolve(promise);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("service timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
