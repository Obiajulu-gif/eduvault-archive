/**
 * Synthetic upload-purchase-download health probe (#1216).
 *
 * This module exercises the full creator-to-buyer value path that the
 * existing journey monitor does not cover end to end:
 *
 *   validate_upload -> create_material -> checkout_quote ->
 *   purchase_confirm -> verify_authorized_access ->
 *   verify_unauthorized_access_denied -> issue_download_capability ->
 *   verify_download_access
 *
 * The first two steps are the "upload" leg (validation + material creation
 * as the upload pipeline's durable record). The middle steps are the
 * "purchase" leg (quote -> confirm -> entitlement authorize). The final
 * steps are the "download" leg (capability issuance + self-verification),
 * plus a negative authorization check proving a non-buyer is denied.
 *
 * Transport-free by design, mirroring journeyMonitor.js: I/O is injected
 * through adapters, so the probe is fully testable in CI without Mongo,
 * IPFS/Pinata, or Stellar. Production wiring lives in
 * scripts/upload-purchase-download-probe.mjs.
 *
 * Existing contracts are untouched: journeyMonitor.js and
 * syntheticMonitor.js keep their step ids, report shapes, and SLAs. This
 * probe emits a compatible report shape ({ runId, ok, steps, failures,
 * blame }) so alerting can consume both without changes.
 *
 * Recovery / rollback: on any failure the runner stops, marks the remaining
 * steps skipped, and (when an adapter supplies `rollback`) invokes it with
 * the results of the steps that already completed, so partial probe
 * artifacts (synthetic material rows, quotes, purchases, entitlements) can
 * be cleaned up. The CLI ships a concrete cleanup that deletes any row
 * marked `syntheticProbe: <runId>`.
 */

import {
  classifyJourneyFailure,
  newJourneyRunId,
} from "./journeyMonitor.js";

// ---------------------------------------------------------------------------
// Step definitions
// ---------------------------------------------------------------------------

export const PROBE_STEP_IDS = Object.freeze({
  VALIDATE_UPLOAD: "validate_upload",
  CREATE_MATERIAL: "create_material",
  CHECKOUT_QUOTE: "checkout_quote",
  CONFIRM_PURCHASE: "purchase_confirm",
  VERIFY_AUTHORIZED_ACCESS: "verify_authorized_access",
  VERIFY_UNAUTHORIZED_DENIED: "verify_unauthorized_access_denied",
  ISSUE_DOWNLOAD_CAPABILITY: "issue_download_capability",
  VERIFY_DOWNLOAD_ACCESS: "verify_download_access",
});

export const PROBE_STEP_STATUSES = Object.freeze({
  PASSED: "passed",
  FAILED: "failed",
  SKIPPED: "skipped",
});

/**
 * The probe path, in order. `dependency` names the first thing to
 * investigate when the step fails (operator-facing "blame"), matching the
 * journey monitor convention.
 */
export const PROBE_DEFINITION = Object.freeze([
  {
    id: PROBE_STEP_IDS.VALIDATE_UPLOAD,
    name: "Validate synthetic upload payload",
    dependency: "upload-validation",
  },
  {
    id: PROBE_STEP_IDS.CREATE_MATERIAL,
    name: "Persist synthetic material (upload record)",
    dependency: "mongodb:materials",
  },
  {
    id: PROBE_STEP_IDS.CHECKOUT_QUOTE,
    name: "Create checkout quote",
    dependency: "checkout-quotes",
  },
  {
    id: PROBE_STEP_IDS.CONFIRM_PURCHASE,
    name: "Confirm purchase and grant entitlement",
    dependency: "mongodb:purchases",
  },
  {
    id: PROBE_STEP_IDS.VERIFY_AUTHORIZED_ACCESS,
    name: "Verify buyer is authorized",
    dependency: "entitlement-policy",
  },
  {
    id: PROBE_STEP_IDS.VERIFY_UNAUTHORIZED_DENIED,
    name: "Verify non-buyer is denied (negative authorization)",
    dependency: "entitlement-policy",
  },
  {
    id: PROBE_STEP_IDS.ISSUE_DOWNLOAD_CAPABILITY,
    name: "Issue download capability",
    dependency: "download-capability",
  },
  {
    id: PROBE_STEP_IDS.VERIFY_DOWNLOAD_ACCESS,
    name: "Verify download capability",
    dependency: "download-capability",
  },
]);

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export class ProbeAuthorizationError extends Error {
  constructor(message = "Unauthorized synthetic probe operation.") {
    super(message);
    this.name = "ProbeAuthorizationError";
    this.status = 403;
  }
}

export function assertProbeAuthorized(actor) {
  if (!actor || (actor.role !== "admin" && actor.role !== "operator" && actor.role !== "service")) {
    throw new ProbeAuthorizationError(
      "Only an admin, operator, or service identity may run the upload-purchase-download probe."
    );
  }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

class ProbeStepTimeoutError extends Error {
  constructor(stepId, timeoutMs) {
    super(`Probe step "${stepId}" timed out after ${timeoutMs}ms`);
    this.name = "ProbeStepTimeoutError";
    this.code = "probe_step_timeout";
  }
}

async function runStepWithTimeout(fn, step, timeoutMs, context) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fn(context);
  let timer;
  try {
    return await Promise.race([
      fn(context),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ProbeStepTimeoutError(step.id, timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run the upload-purchase-download probe.
 *
 * @param {object} params
 * @param {{ steps: Record<string, (ctx) => any>, rollback?: (ctx) => any }} params.adapters
 *   One async function per PROBE_DEFINITION step id. Receives a sliding
 *   context { runId, probeId, results, step, attempt } where `results`
 *   accumulates earlier step details. Optional async `rollback` is called
 *   once, after a failure, with the same context so partial artifacts can
 *   be cleaned up.
 * @param {string} [params.runId]
 * @param {() => number} [params.now]              Injectable clock.
 * @param {number} [params.stepTimeoutMs]          Per-step timeout (default 15s).
 * @param {number} [params.maxRetries]             Retries per step for retryable
 *                                                 failures (default 0). Errors
 *                                                 flagged `retryable: false`
 *                                                 (or matching the journey
 *                                                 classifier's non-retryable
 *                                                 patterns) are never retried.
 * @param {object} [params.actor]                  When supplied, must be an
 *                                                 authorized admin/operator/service
 *                                                 identity (see assertProbeAuthorized).
 * @param {(event: object) => void} [params.onStep] Progress observer.
 * @returns {Promise<ProbeReport>}
 */
export async function runUploadPurchaseDownloadProbe({
  adapters,
  runId = newJourneyRunId(),
  now = () => Date.now(),
  stepTimeoutMs = 15_000,
  maxRetries = 0,
  actor,
  onStep,
} = {}) {
  if (actor) assertProbeAuthorized(actor);
  if (!adapters || typeof adapters.steps !== "object" || adapters.steps === null) {
    throw new Error("runUploadPurchaseDownloadProbe requires adapters with a steps map");
  }

  const probeId = runId;
  const startedAtMs = now();
  const steps = [];
  const results = {};
  let failed = false;
  let rollbackError = null;

  const context = () => ({ runId, probeId, results, now });

  for (const definition of PROBE_DEFINITION) {
    const stepFn = adapters.steps[definition.id];
    const baseStep = {
      id: definition.id,
      name: definition.name,
      dependency: definition.dependency,
      detail: null,
      error: null,
    };

    if (failed) {
      const skipped = { ...baseStep, status: PROBE_STEP_STATUSES.SKIPPED, startedAt: null, durationMs: 0 };
      steps.push(skipped);
      onStep?.(skipped);
      continue;
    }

    if (typeof stepFn !== "function") {
      failed = true;
      const misconfigured = {
        ...baseStep,
        status: PROBE_STEP_STATUSES.FAILED,
        startedAt: new Date(startedAtMs).toISOString(),
        durationMs: 0,
        error: {
          dependency: definition.dependency,
          code: "probe_step_missing",
          message: `Adapters have no implementation for probe step "${definition.id}"`,
          retryable: false,
        },
      };
      steps.push(misconfigured);
      onStep?.(misconfigured);
      continue;
    }

    const stepStarted = now();
    const startedAt = new Date(stepStarted).toISOString();
    try {
      let detail;
      let lastError = null;
      const retries = Math.max(0, Number(maxRetries) || 0);

      for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
          detail = await runStepWithTimeout(
            (ctx) => stepFn({ ...ctx, step: definition, attempt }),
            definition,
            stepTimeoutMs,
            context(),
          );
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          // Never retry a failure the classifier deems non-retryable.
          const classified = classifyJourneyFailure(error, definition);
          if (!classified.retryable) break;
          if (attempt < retries) {
            await new Promise((r) => setTimeout(r, Math.min(25 * Math.pow(2, attempt), 200)));
          }
        }
      }

      if (lastError) throw lastError;

      const completed = {
        ...baseStep,
        status: PROBE_STEP_STATUSES.PASSED,
        startedAt,
        durationMs: Math.max(0, now() - stepStarted),
        detail: detail === undefined ? null : detail,
      };
      results[definition.id] = completed.detail;
      steps.push(completed);
      onStep?.(completed);
    } catch (error) {
      failed = true;
      const completed = {
        ...baseStep,
        status: PROBE_STEP_STATUSES.FAILED,
        startedAt,
        durationMs: Math.max(0, now() - stepStarted),
        error: classifyJourneyFailure(error, definition),
      };
      steps.push(completed);
      onStep?.(completed);
    }
  }

  if (failed && typeof adapters.rollback === "function") {
    try {
      await adapters.rollback(context());
    } catch (error) {
      rollbackError = {
        code: error?.code || "probe_rollback_failed",
        message: String(error?.message || error).slice(0, 500),
      };
    }
  }

  const finishedAtMs = now();
  const failures = steps
    .filter((step) => step.status === PROBE_STEP_STATUSES.FAILED)
    .map((step) => ({
      stepId: step.id,
      dependency: step.error.dependency,
      code: step.error.code,
      message: step.error.message,
    }));

  const blameCounts = new Map();
  for (const failure of failures) {
    const entry = blameCounts.get(failure.dependency) || { dependency: failure.dependency, failures: 0, stepIds: [] };
    entry.failures += 1;
    entry.stepIds.push(failure.stepId);
    blameCounts.set(failure.dependency, entry);
  }
  const breakdown = [...blameCounts.values()].sort((a, b) => b.failures - a.failures);

  return {
    runId,
    probeId,
    ok: !failed,
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: Math.max(0, finishedAtMs - startedAtMs),
    steps,
    failures,
    blame: {
      primary: breakdown[0]?.dependency ?? null,
      breakdown,
    },
    rollbackError,
  };
}

/**
 * Dry-run adapters: every step passes immediately without I/O. Used by the
 * CLI --dry-run mode and by tests that only need the orchestration layer.
 * Optionally fails one step (`failStepId`) and/or makes it flaky
 * (`flakeStepId` fails `flakeAttempts` times before succeeding).
 */
export function buildDryRunProbeAdapters({ failStepId = null, flakeStepId = null, flakeAttempts = 0 } = {}) {
  const steps = {};
  const attempts = new Map();
  for (const definition of PROBE_DEFINITION) {
    steps[definition.id] = async () => {
      if (definition.id === failStepId) {
        const err = new Error(`Injected probe failure at step "${definition.id}"`);
        err.code = "probe_injected_failure";
        throw err;
      }
      if (definition.id === flakeStepId) {
        const seen = (attempts.get(definition.id) ?? 0) + 1;
        attempts.set(definition.id, seen);
        if (seen <= flakeAttempts) {
          const err = new Error(`Transient probe failure at step "${definition.id}" (attempt ${seen})`);
          err.code = "probe_transient_failure";
          throw err;
        }
      }
      return { synthetic: true, step: definition.id };
    };
  }
  return { steps };
}
