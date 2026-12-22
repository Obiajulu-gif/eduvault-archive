#!/usr/bin/env node
/**
 * Synthetic upload-purchase-download health probe CLI (#1216).
 *
 * Usage:
 *   # CI wiring check (no database required):
 *   node scripts/upload-purchase-download-probe.mjs --dry-run
 *
 *   # Live run against a database (all probe steps):
 *   MONGODB_URI="$URI" node scripts/upload-purchase-download-probe.mjs
 *
 *   # Inject a failure for testing alerting (dry-run only):
 *   node scripts/upload-purchase-download-probe.mjs --dry-run --inject-failure=purchase_confirm
 *
 *   # Flake a step (recovers within --max-retries):
 *   node scripts/upload-purchase-download-probe.mjs --dry-run --flake-step=create_material --max-retries=2
 *
 *   # Output full JSON report:
 *   node scripts/upload-purchase-download-probe.mjs --dry-run --json
 *
 * Environment:
 *   MONGODB_URI                              required for live runs
 *   MONGODB_DB                               database name (default: eduvault)
 *   UPLOAD_PROBE_WEBHOOK_URL                 optional JSON webhook for results
 *   UPLOAD_PROBE_STEP_TIMEOUT_MS             per-step timeout (default: 15000)
 *   UPLOAD_PROBE_MAX_RETRIES                 per-step retries (default: 0)
 *
 * Exit codes: 0 = probe ok, 1 = probe failed or crash.
 *
 * Recovery: every synthetic artifact is tagged `syntheticProbe: <runId>`
 * and `syntheticProbe: true`, and is deleted on success as well as after
 * a failure (adapter rollback). Nothing is left behind in the database.
 */

let MongoClient;

import {
  PROBE_STEP_IDS,
  runUploadPurchaseDownloadProbe,
  buildDryRunProbeAdapters,
} from "../src/lib/monitoring/uploadPurchaseDownloadProbe.js";

function log(level, message, extra = {}) {
  console.log(JSON.stringify({ level, message, timestamp: new Date().toISOString(), ...extra }));
}

function parseArgs(argv) {
  const args = {
    dryRun: argv.includes("--dry-run"),
    json: argv.includes("--json"),
    injectFailure: null,
    flakeStep: null,
    maxRetries: Number(process.env.UPLOAD_PROBE_MAX_RETRIES || 0),
    stepTimeoutMs: Number(process.env.UPLOAD_PROBE_STEP_TIMEOUT_MS || 15_000),
  };
  for (const arg of argv) {
    if (arg.startsWith("--inject-failure=")) args.injectFailure = arg.slice("--inject-failure=".length);
    if (arg.startsWith("--flake-step=")) args.flakeStep = arg.slice("--flake-step=".length);
    if (arg.startsWith("--step-timeout-ms=")) args.stepTimeoutMs = Number(arg.slice("--step-timeout-ms=".length));
    if (arg.startsWith("--max-retries=")) args.maxRetries = Number(arg.slice("--max-retries=".length));
  }
  return args;
}

// ---------------------------------------------------------------------------
// Live adapters
// ---------------------------------------------------------------------------

const CREATOR_ADDRESS = "synthetic-probe-creator";
const BUYER_ADDRESS = "synthetic-probe-buyer";
const NON_BUYER_ADDRESS = "synthetic-probe-stranger";
const MATERIAL_ID = "synthetic-probe-material";

async function buildLiveAdapters(db, probeId) {
  const { createCheckoutQuote, consumeCheckoutQuote } = await import("../src/lib/checkout/quotes.js");
  const { getMaterialAccessStatus } = await import("../src/lib/purchases/access.js");
  const { generateCapabilityToken, verifyCapabilityToken } = await import("../src/lib/downloads/capabilityToken.js");
  const { validateUploadPayload, validateUploadFileMetadata } = await import("../src/lib/api/validation.js");

  const tag = { syntheticProbe: true, syntheticProbeRunId: probeId };
  const materialIdFor = (ctx) =>
    ctx.results[PROBE_STEP_IDS.CREATE_MATERIAL]?.materialId ?? MATERIAL_ID;

  const steps = {
    [PROBE_STEP_IDS.VALIDATE_UPLOAD]: async () => {
      // Same server-side validators the upload route runs before pinning.
      const payload = validateUploadPayload({
        title: "Synthetic probe material",
        description: "Created by scripts/upload-purchase-download-probe.mjs — safe to delete.",
        price: 1,
        visibility: "public",
      });
      validateUploadFileMetadata(
        { size: 1024, type: "application/pdf" },
        "file"
      );
      return { title: payload.title, price: payload.price };
    },

    [PROBE_STEP_IDS.CREATE_MATERIAL]: async () => {
      const now = new Date();
      // Idempotent per-run upsert: a retried step (or a crashed previous
      // run with the same runId) reuses the same row instead of duplicating.
      await db.collection("materials").updateOne(
        { materialId: MATERIAL_ID, syntheticProbeRunId: probeId },
        {
          $set: {
            materialId: MATERIAL_ID,
            title: "Synthetic upload-purchase-download probe material",
            description: "Created by scripts/upload-purchase-download-probe.mjs — safe to delete.",
            price: 1,
            asset: "XLM",
            visibility: "public",
            userAddress: CREATOR_ADDRESS,
            ...tag,
            updatedAt: now,
          },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true }
      );
      const doc = await db.collection("materials").findOne({ materialId: MATERIAL_ID, syntheticProbeRunId: probeId });
      return { materialId: doc.materialId, documentId: String(doc._id ?? doc.materialId) };
    },

    [PROBE_STEP_IDS.CHECKOUT_QUOTE]: async ({ results }) => {
      const quote = await createCheckoutQuote(db, {
        materialId: results[PROBE_STEP_IDS.CREATE_MATERIAL].materialId,
        buyerAddress: BUYER_ADDRESS,
      });
      await db.collection("checkout_quotes").updateOne(
        { quoteId: quote.quoteId },
        { $set: { ...tag } }
      );
      return { quoteId: quote.quoteId };
    },

    [PROBE_STEP_IDS.CONFIRM_PURCHASE]: async ({ results }) => {
      const materialId = results[PROBE_STEP_IDS.CREATE_MATERIAL].materialId;
      const quoteId = results[PROBE_STEP_IDS.CHECKOUT_QUOTE]?.quoteId;
      if (!quoteId) throw new Error("Missing quoteId from checkout_quote step");
      await consumeCheckoutQuote(db, { quoteId, materialId, buyerAddress: BUYER_ADDRESS });
      const purchaseId = `synthetic-probe-purchase-${quoteId}`;
      const now = new Date();
      await db.collection("purchases").updateOne(
        { materialId, buyerAddress: BUYER_ADDRESS, syntheticProbeRunId: probeId },
        {
          $set: {
            materialId,
            buyerAddress: BUYER_ADDRESS,
            purchaseId,
            status: "confirmed",
            purchasedAt: now,
            updatedAt: now,
            ...tag,
          },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true }
      );
      // Entitlement row mirrors what the purchase route writes so the
      // authorization steps below exercise the real access policy.
      await db.collection("entitlement_cache").updateOne(
        { materialId, buyerAddress: BUYER_ADDRESS, syntheticProbeRunId: probeId },
        {
          $set: {
            materialId,
            buyerAddress: BUYER_ADDRESS,
            state: "finalized",
            active: true,
            purchaseId,
            updatedAt: now,
            ...tag,
          },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true }
      );
      return { purchaseId };
    },

    [PROBE_STEP_IDS.VERIFY_AUTHORIZED_ACCESS]: async ({ results }) => {
      const materialId = results[PROBE_STEP_IDS.CREATE_MATERIAL].materialId;
      const decision = await getMaterialAccessStatus(db, materialId, BUYER_ADDRESS);
      if (!decision.hasAccess) {
        throw Object.assign(new Error(`Buyer access denied: ${decision.status}`), { dependency: "entitlement-policy" });
      }
      return { status: decision.status };
    },

    [PROBE_STEP_IDS.VERIFY_UNAUTHORIZED_DENIED]: async ({ results }) => {
      // Negative authorization path: a non-buyer must NOT be able to read
      // the private synthetic material through the entitlement policy.
      const materialId = results[PROBE_STEP_IDS.CREATE_MATERIAL].materialId;
      const decision = await getMaterialAccessStatus(db, materialId, NON_BUYER_ADDRESS);
      if (decision.hasAccess) {
        throw Object.assign(
          new Error(`Non-buyer unexpectedly granted access: ${decision.status}`),
          { dependency: "entitlement-policy" }
        );
      }
      return { status: decision.status ?? "denied" };
    },

    [PROBE_STEP_IDS.ISSUE_DOWNLOAD_CAPABILITY]: async ({ results }) => {
      const materialId = results[PROBE_STEP_IDS.CREATE_MATERIAL].materialId;
      const { token, payload } = generateCapabilityToken({
        buyer: BUYER_ADDRESS,
        material: materialId,
        byteRangeStart: 0,
        byteRangeEnd: 1023,
      });
      // Stash the token for the next step via the shared context object.
      results.__capability = { token };
      return { capabilityId: payload.jti };
    },

    [PROBE_STEP_IDS.VERIFY_DOWNLOAD_ACCESS]: async ({ results }) => {
      const materialId = results[PROBE_STEP_IDS.CREATE_MATERIAL].materialId;
      const token = results.__capability?.token;
      if (!token) throw new Error("Missing download capability token from previous step");
      const v = verifyCapabilityToken(token, { buyerAddress: BUYER_ADDRESS, materialId });
      if (!v.valid) {
        throw Object.assign(new Error(`Capability self-verify failed: ${v.reason}`), { dependency: "download-capability" });
      }
      return { verified: true };
    },
  };

  async function rollback() {
    // Delete everything this run created. Tag-scoped, so concurrent probe
    // runs and user data are never touched.
    await Promise.allSettled([
      db.collection("checkout_quotes").deleteMany({ syntheticProbeRunId: probeId }),
      db.collection("purchases").deleteMany({ syntheticProbeRunId: probeId }),
      db.collection("entitlement_cache").deleteMany({ syntheticProbeRunId: probeId }),
      db.collection("materials").deleteMany({ syntheticProbeRunId: probeId }),
    ]);
  }

  return { steps, rollback, cleanup: rollback };
}

async function postWebhook(url, payload) {
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    log("warn", "Webhook delivery failed", { error: String(err?.message || err) });
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));

  log("info", "Upload-purchase-download probe starting", {
    mode: args.dryRun ? "dry-run" : "live",
    injectFailure: args.injectFailure ?? undefined,
    flakeStep: args.flakeStep ?? undefined,
    maxRetries: args.maxRetries,
  });

  let report;
  let cleanup = null;

  if (args.dryRun) {
    const adapters = buildDryRunProbeAdapters({
      failStepId: args.injectFailure,
      flakeStepId: args.flakeStep,
      flakeAttempts: 1,
    });
    report = await runUploadPurchaseDownloadProbe({
      adapters,
      maxRetries: args.maxRetries,
      stepTimeoutMs: args.stepTimeoutMs,
      onStep: (s) => log(s.status === "failed" ? "error" : "info", "Probe step", { id: s.id, status: s.status, durationMs: s.durationMs }),
    });
  } else {
    const mongoUri = process.env.MONGODB_URI;
    if (!mongoUri) {
      log("error", "Missing MONGODB_URI — use --dry-run for CI");
      process.exit(1);
    }
    if (!MongoClient) { const m = await import("mongodb"); MongoClient = m.MongoClient; }
    const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 10_000 });
    await client.connect();
    try {
      const db = client.db(process.env.MONGODB_DB ?? "eduvault");
      const { newJourneyRunId } = await import("../src/lib/monitoring/journeyMonitor.js");
      const probeId = newJourneyRunId();
      const adapters = await buildLiveAdapters(db, probeId);
      cleanup = adapters.cleanup;
      report = await runUploadPurchaseDownloadProbe({
        adapters,
        runId: probeId,
        maxRetries: args.maxRetries,
        stepTimeoutMs: args.stepTimeoutMs,
        onStep: (s) => log(s.status === "failed" ? "error" : "info", "Probe step", { id: s.id, status: s.status, durationMs: s.durationMs }),
      });
      // Rollback already ran on failure inside the runner; on success,
      // remove the artifacts too so the probe leaves no trace.
      await cleanup();
    } finally {
      await client.close();
    }
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    log(report.ok ? "info" : "error", "Probe finished", {
      ok: report.ok,
      durationMs: report.durationMs,
      blame: report.blame.primary,
      failures: report.failures,
    });
  }

  await postWebhook(process.env.UPLOAD_PROBE_WEBHOOK_URL, report);

  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  log("error", "Probe crashed", { error: String(err?.message || err) });
  process.exit(1);
});
