/**
 * Incident Runbook Verification Framework (Issue #1313).
 *
 * Verifies that incident response runbooks remain executable, structurally valid,
 * secret-free, and synchronized with real repository scripts, npm commands, and
 * non-destructive safety probes. Also supports dry-run-first attestation persistence
 * with retry resilience, fail-closed RBAC authorization, and snapshot rollback.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { canonicalize } from "../canonical.js";
import { AppError } from "../errors/AppError.js";

export const RUNBOOK_VERIFY_SCHEMA_VERSION = "incident-runbook-verify-v1";
export const RUNBOOK_ATTESTATION_COLLECTION = "incident_runbook_verifications";

export const RUNBOOK_ISSUE_CODES = Object.freeze({
  RUNBOOK_NOT_FOUND: "runbook_not_found",
  INVALID_MARKDOWN_FORMAT: "invalid_markdown_format",
  MISSING_REQUIRED_SECTION: "missing_required_section",
  MISSING_SCRIPT_TARGET: "missing_script_target",
  MISSING_MODULE_TARGET: "missing_module_target",
  MISSING_NPM_SCRIPT: "missing_npm_script",
  UNSAFE_SECRET_LITERAL: "unsafe_secret_literal",
  PROBE_EXECUTION_FAILED: "probe_execution_failed",
});

export const RUNBOOK_READINESS_STATUS = Object.freeze({
  VERIFIED: "VERIFIED",
  DRIFT_DETECTED: "DRIFT_DETECTED",
  BLOCKED_UNSAFE: "BLOCKED_UNSAFE",
});

export const RUNBOOK_VERIFY_ROLES = Object.freeze(["admin", "operator", "auditor", "system"]);
export const RUNBOOK_MUTATE_ROLES = Object.freeze(["admin", "operator", "system"]);

const UNSAFE_CODES = new Set([
  RUNBOOK_ISSUE_CODES.INVALID_MARKDOWN_FORMAT,
  RUNBOOK_ISSUE_CODES.UNSAFE_SECRET_LITERAL,
  RUNBOOK_ISSUE_CODES.PROBE_EXECUTION_FAILED,
]);

const SECRET_PATTERNS = [
  /\bS[A-Z2-7]{55}\b/, // Stellar secret seed
  /mongodb(?:\+srv)?:\/\/[^/\s:@]+:[^@\s<$"']+@/i, // Embedded Mongo credentials
  /\bsk_live_[0-9a-zA-Z]{16,}\b/,
];

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function compareLex(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
/**
 * Fail-closed RBAC gate for incident runbook verification operations.
 */
export function authorizeIncidentRunbookAction({
  actor,
  action = "verify",
  authorizedRoles = action === "verify" ? RUNBOOK_VERIFY_ROLES : RUNBOOK_MUTATE_ROLES,
  authorize,
} = {}) {
  if (!actor || (typeof actor === "object" && !actor.role && !actor.id && !actor.address)) {
    throw new AppError("AUTH_UNAUTHENTICATED", {
      message: "Authentication is required for incident runbook verification.",
      details: { action },
    });
  }

  if (typeof authorize === "function") {
    const allowed = authorize({ actor, action });
    if (!allowed) {
      throw new AppError("AUTH_FORBIDDEN", {
        message: "Actor is not authorized for incident runbook operations.",
        details: { action },
      });
    }
    return { authorized: true, role: typeof actor === "string" ? actor : actor.role ?? "custom" };
  }

  const role = String(typeof actor === "string" ? actor : actor.role || "").trim().toLowerCase();
  if (!role || !authorizedRoles.includes(role)) {
    throw new AppError("AUTH_FORBIDDEN", {
      message: "Insufficient role for incident runbook verification operations.",
      details: { action, role: role || null, requiredRoles: authorizedRoles },
    });
  }

  return { authorized: true, role };
}

async function withRetries(fn, { maxRetries = 2, retryDelayMs = 10, sleep = defaultSleep } = {}) {
  let attempts = 0;
  let lastError;
  while (attempts <= maxRetries) {
    try {
      const value = await fn(attempts);
      return { value, retries: attempts };
    } catch (error) {
      lastError = error;
      if (error instanceof AppError && !error.retryable) {
        throw error;
      }
      if (attempts >= maxRetries) break;
      attempts += 1;
      if (retryDelayMs > 0) {
        await sleep(retryDelayMs * attempts);
      }
    }
  }
  const wrapped = lastError instanceof Error ? lastError : new Error(String(lastError));
  wrapped.retriesAttempted = attempts;
  throw wrapped;
}

export function extractRunbookReferences(markdownContent) {
  const text = String(markdownContent ?? "");
  const scriptPaths = new Set();
  const modulePaths = new Set();
  const npmScripts = new Set();

  for (const match of text.matchAll(/\bscripts\/[a-zA-Z0-9._/-]+\.(?:mjs|js|sh)\b/g)) {
    scriptPaths.add(match[0]);
  }
  for (const match of text.matchAll(/\bsrc\/[a-zA-Z0-9._/-]+\.(?:mjs|js|ts)\b/g)) {
    modulePaths.add(match[0]);
  }
  for (const match of text.matchAll(/\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g)) {
    npmScripts.add(match[1]);
  }

  return {
    scriptPaths: [...scriptPaths].sort(compareLex),
    modulePaths: [...modulePaths].sort(compareLex),
    npmScripts: [...npmScripts].sort(compareLex),
  };
}
/**
 * Inspects a single runbook file's content against repository files, npm scripts,
 * required headings, and secret-redaction rules.
 */
export async function validateSingleRunbook({
  runbookPath,
  content,
  rootDir,
  packageScripts = {},
  requiredHeadings = [],
  fileExists,
} = {}) {
  const issues = [];
  const raw = String(content ?? "");
  const trimmed = raw.trim();

  if (!trimmed || !/^#\s+\S+/m.test(trimmed)) {
    issues.push({
      code: RUNBOOK_ISSUE_CODES.INVALID_MARKDOWN_FORMAT,
      runbookPath,
      message: `Runbook "${runbookPath}" lacks a valid top-level Markdown heading or is corrupted.`,
    });
    return { runbookPath, references: extractRunbookReferences(""), issues };
  }

  for (const heading of requiredHeadings) {
    if (!raw.toLowerCase().includes(String(heading).toLowerCase())) {
      issues.push({
        code: RUNBOOK_ISSUE_CODES.MISSING_REQUIRED_SECTION,
        runbookPath,
        section: heading,
        message: `Runbook "${runbookPath}" is missing required section "${heading}".`,
      });
    }
  }

  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(raw)) {
      issues.push({
        code: RUNBOOK_ISSUE_CODES.UNSAFE_SECRET_LITERAL,
        runbookPath,
        message: `Runbook "${runbookPath}" contains an unredacted credential or secret literal.`,
      });
      break;
    }
  }

  const references = extractRunbookReferences(raw);
  const checkExists =
    typeof fileExists === "function"
      ? fileExists
      : async (relPath) => {
          try {
            await fs.access(path.resolve(rootDir, relPath));
            return true;
          } catch {
            return false;
          }
        };

  for (const scriptRel of references.scriptPaths) {
    if (!(await checkExists(scriptRel))) {
      issues.push({
        code: RUNBOOK_ISSUE_CODES.MISSING_SCRIPT_TARGET,
        runbookPath,
        target: scriptRel,
        message: `Referenced script "${scriptRel}" in "${runbookPath}" does not exist.`,
      });
    }
  }

  for (const modRel of references.modulePaths) {
    if (!(await checkExists(modRel))) {
      issues.push({
        code: RUNBOOK_ISSUE_CODES.MISSING_MODULE_TARGET,
        runbookPath,
        target: modRel,
        message: `Referenced module "${modRel}" in "${runbookPath}" does not exist.`,
      });
    }
  }

  for (const scriptName of references.npmScripts) {
    if (!Object.prototype.hasOwnProperty.call(packageScripts, scriptName)) {
      issues.push({
        code: RUNBOOK_ISSUE_CODES.MISSING_NPM_SCRIPT,
        runbookPath,
        target: scriptName,
        message: `Referenced npm script "${scriptName}" in "${runbookPath}" is missing from package.json.`,
      });
    }
  }

  return { runbookPath, references, issues };
}
export const DEFAULT_INCIDENT_RUNBOOKS = Object.freeze([
  "docs/incident-recovery-runbook.md",
  "docs/incident-drill-runbook.md",
  "docs/PROJECTION_RECONCILIATION_RUNBOOK.md",
]);

/**
 * Verifies a set of incident runbooks and optional non-destructive guard probes.
 */
export async function verifyIncidentRunbooks({
  rootDir = process.cwd(),
  runbooks = DEFAULT_INCIDENT_RUNBOOKS,
  requiredHeadings = [],
  probes = [],
  actor,
  authorize,
  readFile,
  fileExists,
  packageScripts = null,
  maxRetries = 2,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const auth = authorizeIncidentRunbookAction({ actor, action: "verify", authorize });
  let retriesUsed = 0;

  const reader =
    typeof readFile === "function"
      ? readFile
      : (rel) => fs.readFile(path.resolve(rootDir, rel), "utf8");

  let resolvedScripts = packageScripts;
  if (!resolvedScripts) {
    try {
      const pkgRes = await withRetries(async () => JSON.parse(await reader("package.json")), {
        maxRetries,
        retryDelayMs,
        sleep,
      });
      retriesUsed += pkgRes.retries;
      resolvedScripts = pkgRes.value?.scripts ?? {};
    } catch {
      resolvedScripts = {};
    }
  }

  const issues = [];
  const runbookSummaries = [];

  for (const runbookPath of [...runbooks].sort(compareLex)) {
    let content = null;
    try {
      const loaded = await withRetries(() => reader(runbookPath), {
        maxRetries,
        retryDelayMs,
        sleep,
      });
      retriesUsed += loaded.retries;
      content = loaded.value;
    } catch {
      issues.push({
        code: RUNBOOK_ISSUE_CODES.RUNBOOK_NOT_FOUND,
        runbookPath,
        message: `Runbook "${runbookPath}" could not be found.`,
      });
      runbookSummaries.push({ runbookPath, ok: false, issueCount: 1, references: null });
      continue;
    }

    const result = await validateSingleRunbook({
      runbookPath,
      content,
      rootDir,
      packageScripts: resolvedScripts,
      requiredHeadings,
      fileExists,
    });
    issues.push(...result.issues);
    runbookSummaries.push({
      runbookPath,
      ok: result.issues.length === 0,
      issueCount: result.issues.length,
      references: result.references,
    });
  }

  const probeResults = [];
  for (const probe of probes) {
    const probeId = String(probe?.id || "unnamed_probe");
    try {
      const executed = await withRetries(() => Promise.resolve(probe.run()), {
        maxRetries,
        retryDelayMs,
        sleep,
      });
      retriesUsed += executed.retries;
      const ok = executed.value?.ok !== false;
      probeResults.push({ id: probeId, ok, message: executed.value?.message ?? "ok" });
      if (!ok) {
        issues.push({
          code: RUNBOOK_ISSUE_CODES.PROBE_EXECUTION_FAILED,
          probeId,
          message: executed.value?.message || `Runbook probe "${probeId}" reported failure.`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      probeResults.push({ id: probeId, ok: false, message: msg });
      issues.push({
        code: RUNBOOK_ISSUE_CODES.PROBE_EXECUTION_FAILED,
        probeId,
        message: `Runbook probe "${probeId}" threw: ${msg}`,
      });
    }
  }
  issues.sort((a, b) => compareLex(canonicalize(a), canonicalize(b)));

  const hasUnsafeViolation = issues.some((i) => UNSAFE_CODES.has(i.code));
  const readinessStatus =
    issues.length === 0
      ? RUNBOOK_READINESS_STATUS.VERIFIED
      : hasUnsafeViolation
        ? RUNBOOK_READINESS_STATUS.BLOCKED_UNSAFE
        : RUNBOOK_READINESS_STATUS.DRIFT_DETECTED;

  const byCode = Object.fromEntries(
    Object.values(RUNBOOK_ISSUE_CODES).map((code) => [
      code,
      issues.filter((i) => i.code === code).length,
    ])
  );

  const reportDigest = sha256Hex(
    canonicalize({
      schemaVersion: RUNBOOK_VERIFY_SCHEMA_VERSION,
      readinessStatus,
      runbooks: runbookSummaries,
      probes: probeResults,
      issues,
    })
  );

  const timestamp = now() instanceof Date ? now().toISOString() : new Date(now()).toISOString();
  const actorId = typeof actor === "string" ? actor : actor.id || actor.address || auth.role;

  const report = {
    schemaVersion: RUNBOOK_VERIFY_SCHEMA_VERSION,
    ok: issues.length === 0,
    readinessStatus,
    hasUnsafeViolation,
    reportDigest,
    runbookCount: runbookSummaries.length,
    probeCount: probeResults.length,
    issueCount: issues.length,
    byCode,
    runbooks: runbookSummaries,
    probes: probeResults,
    issues,
    retriesUsed,
    verifiedAt: timestamp,
    verifiedBy: actorId,
  };

  if (typeof auditSink === "function") {
    await auditSink({
      action: "ops.incident_runbooks_verified",
      actor: actorId,
      ok: report.ok,
      readinessStatus: report.readinessStatus,
      issueCount: report.issueCount,
      reportDigest,
      timestamp,
    });
  }

  return report;
}
/**
 * Restores `incident_runbook_verifications` to a pre-attestation rollback snapshot.
 */
export async function rollbackIncidentRunbookVerification({
  db,
  rollbackSnapshot,
  actor,
  authorize,
  reason = "runbook_attestation_rollback",
  maxRetries = 2,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const auth = authorizeIncidentRunbookAction({ actor, action: "rollback", authorize });

  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "rollbackIncidentRunbookVerification requires a valid db handle.",
      details: { field: "db" },
    });
  }
  if (!rollbackSnapshot || !Array.isArray(rollbackSnapshot.entries)) {
    throw new AppError("VALIDATION_FIELD", {
      message: "rollbackSnapshot with entries array is required.",
      details: { field: "rollbackSnapshot" },
    });
  }

  const col = db.collection(RUNBOOK_ATTESTATION_COLLECTION);
  let retriesUsed = 0;
  const delRes = await withRetries(() => col.deleteMany({}), { maxRetries, retryDelayMs, sleep });
  retriesUsed += delRes.retries;

  let restoredCount = 0;
  if (rollbackSnapshot.entries.length > 0) {
    const copy = rollbackSnapshot.entries.map((d) => ({ ...d }));
    const insRes = await withRetries(() => col.insertMany(copy), { maxRetries, retryDelayMs, sleep });
    retriesUsed += insRes.retries;
    restoredCount = insRes.value?.insertedCount ?? copy.length;
  }

  const timestamp = now() instanceof Date ? now().toISOString() : new Date(now()).toISOString();
  const actorId = typeof actor === "string" ? actor : actor.id || actor.address || auth.role;

  if (typeof auditSink === "function") {
    await auditSink({
      action: "ops.incident_runbook_attestation_rolled_back",
      actor: actorId,
      restoredCount,
      reason,
      timestamp,
    });
  }

  return { ok: true, restoredCount, reason, retriesUsed, rolledBackAt: timestamp };
}

/**
 * Verifies runbooks and records a deterministic readiness attestation when healthy,
 * capturing a rollback snapshot and reverting automatically on write failure.
 */
export async function executeIncidentRunbookAttestation({
  db,
  actor,
  authorize,
  dryRun = true,
  rollbackOnFailure = true,
  verifyOptions = {},
  maxRetries = 2,
  retryDelayMs = 10,
  sleep = defaultSleep,
  now = () => new Date(),
  auditSink = null,
} = {}) {
  const auth = authorizeIncidentRunbookAction({ actor, action: "attest", authorize });

  if (!db || typeof db.collection !== "function") {
    throw new AppError("VALIDATION_FIELD", {
      message: "executeIncidentRunbookAttestation requires a valid db handle.",
      details: { field: "db" },
    });
  }

  const col = db.collection(RUNBOOK_ATTESTATION_COLLECTION);
  const existing = await withRetries(() => col.find({}).toArray(), { maxRetries, retryDelayMs, sleep });
  const rollbackSnapshot = {
    capturedAt: (now() instanceof Date ? now() : new Date(now())).toISOString(),
    entries: existing.value.map((d) => ({ ...d })),
  };

  const report = await verifyIncidentRunbooks({
    ...verifyOptions,
    actor,
    authorize,
    maxRetries,
    retryDelayMs,
    sleep,
    now,
    auditSink,
  });

  if (dryRun || !report.ok) {
    return { ...report, dryRun, persisted: false, rolledBack: false, rollbackSnapshot };
  }

  const actorId = typeof actor === "string" ? actor : actor.id || actor.address || auth.role;
  try {
    await withRetries(
      () =>
        col.insertMany([
          {
            schemaVersion: RUNBOOK_VERIFY_SCHEMA_VERSION,
            reportDigest: report.reportDigest,
            readinessStatus: report.readinessStatus,
            runbookCount: report.runbookCount,
            verifiedAt: report.verifiedAt,
            verifiedBy: actorId,
          },
        ]),
      { maxRetries, retryDelayMs, sleep }
    );
    return { ...report, dryRun: false, persisted: true, rolledBack: false, rollbackSnapshot };
  } catch (err) {
    let rollbackResult = null;
    if (rollbackOnFailure) {
      rollbackResult = await rollbackIncidentRunbookVerification({
        db,
        rollbackSnapshot,
        actor,
        authorize,
        reason: "attestation_write_failed",
        maxRetries,
        retryDelayMs,
        sleep,
        now,
      });
    }
    return {
      ...report,
      ok: false,
      dryRun: false,
      persisted: false,
      rolledBack: Boolean(rollbackResult?.ok),
      rollbackResult,
      rollbackSnapshot,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
