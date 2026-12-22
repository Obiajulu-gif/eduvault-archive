/**
 * Cached, single-flight wrapper for the dependency probe behind the public
 * status endpoint (#1309).
 *
 * The probe touches MongoDB, Pinata, Horizon and Soroban RPC. An anonymous,
 * unauthenticated endpoint must not trigger those on every request, and an
 * outage must not turn into a probe stampede. This wrapper gives:
 *
 *   - fresh results reused for `ttlMs` (O(1) memory: one report)
 *   - concurrent callers share one in-flight probe
 *   - up to `maxAttempts` tries with exponential backoff
 *   - if every attempt fails, the last report is served as `stale` for up to
 *     `staleMs`; beyond that the error is rethrown so the caller reports
 *     "unknown" instead of presenting an old report as current
 */
export function createCachedReportProvider(probe, {
  ttlMs = 15_000,
  staleMs = 120_000,
  maxAttempts = 2,
  retryDelayMs = 100,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof probe !== 'function') throw new TypeError('probe must be a function');

  let last = null; // { report, at }
  let inFlight = null;

  async function refresh() {
    let failure;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const report = await probe();
        last = { report, at: now() };
        return { report, stale: false, ageMs: 0 };
      } catch (error) {
        failure = error;
        if (attempt < maxAttempts) await sleep(retryDelayMs * 2 ** (attempt - 1));
      }
    }
    const ageMs = last ? now() - last.at : Infinity;
    if (ageMs <= staleMs) return { report: last.report, stale: true, ageMs };
    throw failure;
  }

  return async function getReport() {
    if (last && now() - last.at < ttlMs) return { report: last.report, stale: false, ageMs: now() - last.at };
    inFlight ??= refresh().finally(() => { inFlight = null; });
    return inFlight;
  };
}
