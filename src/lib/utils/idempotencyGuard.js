/**
 * Duplicate-submission guard (#1265). The first caller for a key runs the
 * handler; concurrent duplicates await the same in-flight promise, and later
 * duplicates get the stored result. A failed first attempt is not cached, so
 * the client can retry safely.
 */
export function createIdempotencyGuard({ ttlMs = 60_000, now = Date.now } = {}) {
  const inFlight = new Map();
  const done = new Map();

  return async function once(key, handler) {
    const finished = done.get(key);
    if (finished && finished.expiresAt > now()) return finished.value;
    if (inFlight.has(key)) return inFlight.get(key);

    const promise = (async () => {
      try {
        const value = await handler();
        done.set(key, { value, expiresAt: now() + ttlMs });
        return value;
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, promise);
    return promise;
  };
}
