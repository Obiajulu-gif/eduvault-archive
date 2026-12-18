/**
 * Synthetic monitoring for critical journeys (#1263).
 *
 * A journey is an ordered list of named steps (login, browse, purchase...).
 * `runJourney` executes them in order with a per-step timeout, stops at the
 * first failure (later steps depend on earlier ones) and reports which step
 * broke and how long each took. Probes must use synthetic accounts only.
 */
export async function runJourney(journey, { now = Date.now, stepTimeoutMs = 5000 } = {}) {
  const steps = [];
  for (const step of journey.steps) {
    const started = now();
    let timer;
    try {
      await Promise.race([
        step.run(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("step timed out")), stepTimeoutMs);
        }),
      ]);
      steps.push({ name: step.name, ok: true, ms: now() - started });
    } catch (err) {
      steps.push({ name: step.name, ok: false, ms: now() - started, error: err.message });
      return { journey: journey.name, ok: false, failedStep: step.name, steps };
    } finally {
      clearTimeout(timer);
    }
  }
  return { journey: journey.name, ok: true, failedStep: null, steps };
}

export async function runAllJourneys(journeys, options) {
  const results = [];
  for (const journey of journeys) results.push(await runJourney(journey, options));
  return { ok: results.every((r) => r.ok), results };
}
