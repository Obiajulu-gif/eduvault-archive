import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  RUNBOOK_ISSUE_CODES,
  RUNBOOK_READINESS_STATUS,
  RUNBOOK_ATTESTATION_COLLECTION,
  verifyIncidentRunbooks,
  executeIncidentRunbookAttestation,
  rollbackIncidentRunbookVerification,
} from "../../src/lib/ops/incidentRunbookVerifier.js";
import { main as runVerifierCli } from "../../scripts/verify-incident-runbooks.mjs";

const noSleep = async () => {};

function createInMemoryCollection(initial = []) {
  let docs = initial.map((d) => ({ ...d }));
  return {
    get docs() {
      return docs;
    },
    find() {
      const snapshot = docs.map((d) => ({ ...d }));
      return {
        async toArray() {
          return snapshot;
        },
      };
    },
    async deleteMany() {
      const deletedCount = docs.length;
      docs = [];
      return { deletedCount };
    },
    async insertMany(batch) {
      for (const item of batch) docs.push({ ...item });
      return { insertedCount: batch.length };
    },
  };
}

function createMockDb(seed = {}) {
  const map = new Map(
    Object.entries(seed).map(([name, rows]) => [name, createInMemoryCollection(rows)])
  );
  return {
    collection(name) {
      if (!map.has(name)) map.set(name, createInMemoryCollection());
      return map.get(name);
    },
  };
}

describe("incident runbook verification scripts (#1313)", () => {
  it("normal path: verifies real repository incident runbooks and CLI probes deterministically", async () => {
    const audits = [];
    const report = await verifyIncidentRunbooks({
      actor: { id: "op-1", role: "operator" },
      probes: [{ id: "kill_switch_guard", run: () => ({ ok: true, message: "ready" }) }],
      auditSink: (ev) => audits.push(ev),
    });

    assert.equal(report.ok, true);
    assert.equal(report.readinessStatus, RUNBOOK_READINESS_STATUS.VERIFIED);
    assert.equal(report.issueCount, 0);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, "ops.incident_runbooks_verified");

    const exitCode = await runVerifierCli(["--dry-run", "--json"]);
    assert.equal(exitCode, 0);
  });
  it("failure path: classifies corrupt markdown, missing scripts/npm commands, leaked secrets, and probe failures", async () => {
    const files = {
      "docs/corrupt.md": "IyBiYXNlNjQgY29ycnVwdGlvbg==",
      "docs/drifted.md": [
        "# Drifted Runbook",
        "Run `node scripts/missing-tool.mjs` and `npm run missing:cmd`.",
        "See `src/lib/ops/nonexistent.js`.",
        "Leaked URI: mongodb://admin:SuperSecretPass123@cluster.local/eduvault",
      ].join("\n"),
    };

    const report = await verifyIncidentRunbooks({
      actor: { id: "aud-1", role: "auditor" },
      runbooks: ["docs/corrupt.md", "docs/drifted.md", "docs/absent.md"],
      requiredHeadings: ["Containment"],
      packageScripts: { "recovery:checks": "node scripts/incident-recovery-checks.mjs" },
      readFile: async (rel) => {
        if (!(rel in files)) throw new Error("ENOENT");
        return files[rel];
      },
      fileExists: async () => false,
      probes: [{ id: "broken_guard", run: () => ({ ok: false, message: "cap guard regressed" }) }],
    });

    assert.equal(report.ok, false);
    assert.equal(report.readinessStatus, RUNBOOK_READINESS_STATUS.BLOCKED_UNSAFE);
    assert.equal(report.byCode[RUNBOOK_ISSUE_CODES.INVALID_MARKDOWN_FORMAT], 1);
    assert.equal(report.byCode[RUNBOOK_ISSUE_CODES.RUNBOOK_NOT_FOUND], 1);
    assert.equal(report.byCode[RUNBOOK_ISSUE_CODES.MISSING_REQUIRED_SECTION], 1);
    assert.equal(report.byCode[RUNBOOK_ISSUE_CODES.MISSING_SCRIPT_TARGET], 1);
    assert.equal(report.byCode[RUNBOOK_ISSUE_CODES.MISSING_MODULE_TARGET], 1);
    assert.equal(report.byCode[RUNBOOK_ISSUE_CODES.MISSING_NPM_SCRIPT], 1);
    assert.equal(report.byCode[RUNBOOK_ISSUE_CODES.UNSAFE_SECRET_LITERAL], 1);
    assert.equal(report.byCode[RUNBOOK_ISSUE_CODES.PROBE_EXECUTION_FAILED], 1);
  });

  it("retry & rollback path: recovers from transient probe/read errors and rolls back failed attestation writes", async () => {
    let probeCalls = 0;
    const retried = await verifyIncidentRunbooks({
      actor: "system",
      runbooks: ["docs/ok.md"],
      packageScripts: {},
      readFile: async () => "# Healthy Runbook\nAll checks nominal.",
      fileExists: async () => true,
      probes: [
        {
          id: "flaky_probe",
          run: () => {
            probeCalls += 1;
            if (probeCalls === 1) throw new Error("transient RPC timeout");
            return { ok: true };
          },
        },
      ],
      maxRetries: 2,
      retryDelayMs: 0,
      sleep: noSleep,
    });
    assert.equal(retried.ok, true);
    assert.equal(retried.retriesUsed, 1);

    const baseDb = createMockDb({
      [RUNBOOK_ATTESTATION_COLLECTION]: [{ reportDigest: "prev-digest", verifiedBy: "op-0" }],
    });
    let blockNewInsert = true;
    const failingDb = {
      collection(name) {
        const col = baseDb.collection(name);
        return {
          ...col,
          async insertMany(batch) {
            if (blockNewInsert && batch[0]?.reportDigest !== "prev-digest") {
              throw new Error("primary stepped down");
            }
            return col.insertMany(batch);
          },
        };
      },
    };

    const failedAttest = await executeIncidentRunbookAttestation({
      db: failingDb,
      actor: { id: "op-2", role: "operator" },
      dryRun: false,
      verifyOptions: {
        runbooks: ["docs/ok.md"],
        packageScripts: {},
        readFile: async () => "# Healthy Runbook\nNominal.",
        fileExists: async () => true,
      },
      maxRetries: 1,
      retryDelayMs: 0,
      sleep: noSleep,
    });

    assert.equal(failedAttest.ok, false);
    assert.equal(failedAttest.rolledBack, true);
    assert.equal(baseDb.collection(RUNBOOK_ATTESTATION_COLLECTION).docs.length, 1);
    assert.equal(baseDb.collection(RUNBOOK_ATTESTATION_COLLECTION).docs[0].reportDigest, "prev-digest");

    blockNewInsert = false;
    const manualRollback = await rollbackIncidentRunbookVerification({
      db: baseDb,
      rollbackSnapshot: { entries: [] },
      actor: { id: "adm-1", role: "admin" },
    });
    assert.equal(manualRollback.ok, true);
    assert.equal(baseDb.collection(RUNBOOK_ATTESTATION_COLLECTION).docs.length, 0);
  });

  it("authorization path: fails closed for unauthenticated users, learners, creators, and auditor mutations", async () => {
    const db = createMockDb();
    await assert.rejects(
      () => verifyIncidentRunbooks({ actor: null }),
      (err) => err.status === 401 && err.code === "AUTH_UNAUTHENTICATED"
    );
    for (const role of ["learner", "creator"]) {
      await assert.rejects(
        () => verifyIncidentRunbooks({ actor: { id: "u1", role } }),
        (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
      );
    }
    await assert.rejects(
      () => executeIncidentRunbookAttestation({ db, actor: { id: "a1", role: "auditor" }, dryRun: false }),
      (err) => err.status === 403 && err.code === "AUTH_FORBIDDEN"
    );
  });
});
