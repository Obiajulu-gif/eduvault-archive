/**
 * Tests for the synthetic upload-purchase-download health probe (#1216).
 *
 * The probe exists so the full creator-upload -> buyer-purchase ->
 * buyer-download value path has a runnable, blamable health check. These
 * tests pin the reporting contract and the normal / failure / retry /
 * authorization / rollback behaviours the issue requires.
 *
 * All tests use injected adapters — no database or network required.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  PROBE_DEFINITION,
  PROBE_STEP_IDS,
  PROBE_STEP_STATUSES,
  ProbeAuthorizationError,
  assertProbeAuthorized,
  buildDryRunProbeAdapters,
  runUploadPurchaseDownloadProbe,
} from "../../src/lib/monitoring/uploadPurchaseDownloadProbe.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function happyAdapters(overrides = {}) {
  const base = buildDryRunProbeAdapters();
  return { ...base, steps: { ...base.steps, ...overrides } };
}

const ids = (report) => report.steps.map((s) => s.id);

// ---------------------------------------------------------------------------
// Normal path
// ---------------------------------------------------------------------------

describe("upload-purchase-download probe — normal path", () => {
  test("runs every probe step in order and reports ok", async () => {
    const report = await runUploadPurchaseDownloadProbe({ adapters: happyAdapters(), runId: "run-ok" });

    assert.equal(report.ok, true);
    assert.equal(report.runId, "run-ok");
    assert.deepEqual(ids(report), PROBE_DEFINITION.map((s) => s.id));
    for (const step of report.steps) {
      assert.equal(step.status, PROBE_STEP_STATUSES.PASSED);
      assert.ok(step.durationMs >= 0);
      assert.ok(step.dependency);
      assert.equal(step.error, null);
    }
    assert.deepEqual(report.failures, []);
    assert.equal(report.blame.primary, null);
    assert.equal(report.rollbackError, null);
  });

  test("carries step detail forward so later steps can reuse it", async () => {
    const report = await runUploadPurchaseDownloadProbe({
      adapters: happyAdapters({
        [PROBE_STEP_IDS.CREATE_MATERIAL]: async () => ({ materialId: "m-1" }),
        [PROBE_STEP_IDS.CHECKOUT_QUOTE]: async ({ results }) => {
          assert.equal(results[PROBE_STEP_IDS.CREATE_MATERIAL].materialId, "m-1");
          return { quoteId: "q-1" };
        },
        [PROBE_STEP_IDS.CONFIRM_PURCHASE]: async ({ results }) => {
          assert.equal(results[PROBE_STEP_IDS.CHECKOUT_QUOTE].quoteId, "q-1");
          return { purchaseId: "p-1" };
        },
      }),
    });

    assert.equal(report.ok, true);
    assert.deepEqual(report.steps[1].detail, { materialId: "m-1" });
  });

  test("passes an injected clock through duration math", async () => {
    let clock = 1_000;
    const report = await runUploadPurchaseDownloadProbe({
      adapters: happyAdapters(),
      now: () => (clock += 5),
    });
    assert.equal(report.ok, true);
    assert.ok(report.durationMs >= 0);
  });
});

// ---------------------------------------------------------------------------
// Failure path
// ---------------------------------------------------------------------------

describe("upload-purchase-download probe — failure path", () => {
  test("stops at the first failure, skips the rest, and blames the step dependency", async () => {
    const report = await runUploadPurchaseDownloadProbe({
      adapters: happyAdapters({
        [PROBE_STEP_IDS.CONFIRM_PURCHASE]: async () => {
          throw Object.assign(new Error("MongoServerSelectionError: topology was destroyed"), { code: "mongo_down" });
        },
      }),
    });

    assert.equal(report.ok, false);
    assert.deepEqual(ids(report), PROBE_DEFINITION.map((s) => s.id));
    const failed = report.steps.find((s) => s.status === PROBE_STEP_STATUSES.FAILED);
    assert.equal(failed.id, PROBE_STEP_IDS.CONFIRM_PURCHASE);
    assert.equal(failed.error.dependency, "mongodb");
    for (const step of report.steps.slice(4)) {
      assert.equal(step.status, PROBE_STEP_STATUSES.SKIPPED);
    }
    assert.equal(report.failures.length, 1);
    assert.equal(report.blame.primary, "mongodb");
  });

  test("classifies an expired quote as blame on checkout-quotes", async () => {
    const report = await runUploadPurchaseDownloadProbe({
      adapters: happyAdapters({
        [PROBE_STEP_IDS.CONFIRM_PURCHASE]: async () => {
          throw Object.assign(new Error("Checkout quote expired. Refresh the listing to request a new quote."), { code: "QUOTE_EXPIRED" });
        },
      }),
    });

    assert.equal(report.ok, false);
    assert.equal(report.blame.primary, "checkout-quotes");
  });

  test("reports a missing step implementation as a structured failure", async () => {
    const adapters = happyAdapters();
    delete adapters.steps[PROBE_STEP_IDS.VERIFY_UNAUTHORIZED_DENIED];
    const report = await runUploadPurchaseDownloadProbe({ adapters });

    assert.equal(report.ok, false);
    const failed = report.steps.find((s) => s.status === PROBE_STEP_STATUSES.FAILED);
    assert.equal(failed.id, PROBE_STEP_IDS.VERIFY_UNAUTHORIZED_DENIED);
    assert.equal(failed.error.code, "probe_step_missing");
    assert.equal(failed.error.retryable, false);
  });

  test("times out a hanging step and still reports the rest as skipped", async () => {
    const report = await runUploadPurchaseDownloadProbe({
      adapters: happyAdapters({
        [PROBE_STEP_IDS.CREATE_MATERIAL]: async () => new Promise(() => {}),
      }),
      stepTimeoutMs: 25,
    });

    assert.equal(report.ok, false);
    const failed = report.steps.find((s) => s.status === PROBE_STEP_STATUSES.FAILED);
    assert.equal(failed.id, PROBE_STEP_IDS.CREATE_MATERIAL);
    assert.equal(failed.error.code, "probe_step_timeout");
  });
});

// ---------------------------------------------------------------------------
// Retry path
// ---------------------------------------------------------------------------

describe("upload-purchase-download probe — retry path", () => {
  test("recovers a flaky step when maxRetries covers the flake", async () => {
    const report = await runUploadPurchaseDownloadProbe({
      adapters: buildDryRunProbeAdapters({
        flakeStepId: PROBE_STEP_IDS.CREATE_MATERIAL,
        flakeAttempts: 2,
      }),
      maxRetries: 2,
    });

    assert.equal(report.ok, true);
    assert.deepEqual(report.failures, []);
  });

  test("fails a flaky step when retries are exhausted", async () => {
    const report = await runUploadPurchaseDownloadProbe({
      adapters: buildDryRunProbeAdapters({
        flakeStepId: PROBE_STEP_IDS.CREATE_MATERIAL,
        flakeAttempts: 3,
      }),
      maxRetries: 1,
    });

    assert.equal(report.ok, false);
    const failed = report.steps.find((s) => s.status === PROBE_STEP_STATUSES.FAILED);
    assert.equal(failed.id, PROBE_STEP_IDS.CREATE_MATERIAL);
  });

  test("never retries a non-retryable (validation) failure, even with maxRetries", async () => {
    let calls = 0;
    const report = await runUploadPurchaseDownloadProbe({
      adapters: happyAdapters({
        // Matches the journey classifier's non-retryable "invalid" pattern.
        [PROBE_STEP_IDS.VALIDATE_UPLOAD]: async () => {
          calls += 1;
          throw new Error("Invalid visibility");
        },
      }),
      maxRetries: 3,
    });

    assert.equal(report.ok, false);
    assert.equal(calls, 1, "validation failures must not be retried");
    assert.equal(report.blame.primary, "upload-validation");
  });

  test("never retried failures flagged retryable:false", async () => {
    let calls = 0;
    const report = await runUploadPurchaseDownloadProbe({
      adapters: happyAdapters({
        [PROBE_STEP_IDS.CONFIRM_PURCHASE]: async () => {
          calls += 1;
          throw Object.assign(new Error("permanent"), { retryable: false });
        },
      }),
      maxRetries: 3,
    });

    assert.equal(report.ok, false);
    assert.equal(calls, 1);
  });
});

// ---------------------------------------------------------------------------
// Authorization paths
// ---------------------------------------------------------------------------

describe("upload-purchase-download probe — authorization", () => {
  test("negative check: probe fails when a non-buyer would be granted access", async () => {
    const report = await runUploadPurchaseDownloadProbe({
      adapters: happyAdapters({
        [PROBE_STEP_IDS.VERIFY_UNAUTHORIZED_DENIED]: async () => {
          throw Object.assign(
            new Error("Non-buyer unexpectedly granted access: active"),
            { dependency: "entitlement-policy" }
          );
        },
      }),
    });

    assert.equal(report.ok, false);
    const failed = report.steps.find((s) => s.status === PROBE_STEP_STATUSES.FAILED);
    assert.equal(failed.id, PROBE_STEP_IDS.VERIFY_UNAUTHORIZED_DENIED);
    assert.equal(report.blame.primary, "entitlement-policy");
  });

  test("actor gate: unauthorized actors are rejected before any step runs", async () => {
    let ran = false;
    const adapters = happyAdapters({
      [PROBE_STEP_IDS.VALIDATE_UPLOAD]: async () => { ran = true; return {}; },
    });
    await assert.rejects(
      () => runUploadPurchaseDownloadProbe({ adapters, actor: { role: "viewer" } }),
      (err) => err instanceof ProbeAuthorizationError && err.status === 403
    );
    assert.equal(ran, false);
  });

  test("actor gate: admin, operator, and service roles are accepted", async () => {
    for (const role of ["admin", "operator", "service"]) {
      const report = await runUploadPurchaseDownloadProbe({ adapters: happyAdapters(), actor: { role } });
      assert.equal(report.ok, true, `role ${role} should pass`);
    }
  });

  test("assertProbeAuthorized throws for missing or unprivileged actors", () => {
    assert.throws(() => assertProbeAuthorized(null), ProbeAuthorizationError);
    assert.throws(() => assertProbeAuthorized({ role: "viewer" }), ProbeAuthorizationError);
    assert.doesNotThrow(() => assertProbeAuthorized({ role: "admin" }));
  });
});

// ---------------------------------------------------------------------------
// Recovery / rollback
// ---------------------------------------------------------------------------

describe("upload-purchase-download probe — recovery and rollback", () => {
  test("invokes rollback with completed results when a step fails", async () => {
    let rolledBackWith = null;
    const adapters = happyAdapters({
      [PROBE_STEP_IDS.CONFIRM_PURCHASE]: async () => { throw new Error("boom"); },
    });
    adapters.rollback = async (ctx) => { rolledBackWith = ctx; };

    const report = await runUploadPurchaseDownloadProbe({ adapters, runId: "run-rb" });

    assert.equal(report.ok, false);
    assert.ok(rolledBackWith, "rollback must be invoked");
    assert.equal(rolledBackWith.runId, "run-rb");
    assert.ok(rolledBackWith.results[PROBE_STEP_IDS.CREATE_MATERIAL], "completed steps available for cleanup");
    assert.equal(report.rollbackError, null);
  });

  test("does not invoke rollback when every step passes", async () => {
    let called = false;
    const adapters = happyAdapters();
    adapters.rollback = async () => { called = true; };

    const report = await runUploadPurchaseDownloadProbe({ adapters });
    assert.equal(report.ok, true);
    assert.equal(called, false);
  });

  test("surfaces rollback failures on the report without masking the step failure", async () => {
    const adapters = happyAdapters({
      [PROBE_STEP_IDS.CHECKOUT_QUOTE]: async () => { throw new Error("Gateway timeout"); },
    });
    adapters.rollback = async () => { throw new Error("cleanup exploded"); };

    const report = await runUploadPurchaseDownloadProbe({ adapters });

    assert.equal(report.ok, false);
    assert.equal(report.failures[0].stepId, PROBE_STEP_IDS.CHECKOUT_QUOTE);
    assert.equal(report.rollbackError.code, "probe_rollback_failed");
    assert.match(report.rollbackError.message, /cleanup exploded/);
  });

  test("a missing adapters map is a programming error, not a silent pass", async () => {
    await assert.rejects(
      () => runUploadPurchaseDownloadProbe({ adapters: null }),
      /requires adapters with a steps map/
    );
  });
});

// ---------------------------------------------------------------------------
// Contract: existing journey monitor is untouched
// ---------------------------------------------------------------------------

describe("upload-purchase-download probe — contract preservation", () => {
  test("probe steps are distinct from the journey steps and the ordering matches the value path", async () => {
    assert.deepEqual(
      PROBE_DEFINITION.map((s) => s.id),
      [
        "validate_upload",
        "create_material",
        "checkout_quote",
        "purchase_confirm",
        "verify_authorized_access",
        "verify_unauthorized_access_denied",
        "issue_download_capability",
        "verify_download_access",
      ]
    );
  });
});
