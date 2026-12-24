#!/usr/bin/env node
/**
 * scripts/verify-incident-runbooks.mjs
 *
 * Executable verification CLI for incident response runbooks (#1313).
 *
 * Usage:
 *   node scripts/verify-incident-runbooks.mjs --dry-run
 *   node scripts/verify-incident-runbooks.mjs --dry-run --json
 */

import {
  verifyIncidentRunbooks,
  DEFAULT_INCIDENT_RUNBOOKS,
} from "../src/lib/ops/incidentRunbookVerifier.js";
import {
  checkRefundKillSwitch,
  checkSignerCapLimits,
  RecoveryCheckStatus,
} from "../src/lib/ops/incidentRecoveryChecks.js";

function parseArgs(argv) {
  const runbooksArg = argv.find((a) => a.startsWith("--runbooks="));
  return {
    dryRun: !argv.includes("--apply"),
    json: argv.includes("--json"),
    runbooks: runbooksArg
      ? runbooksArg
          .slice("--runbooks=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : DEFAULT_INCIDENT_RUNBOOKS,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  const probes = [
    {
      id: "refund_kill_switch_probe",
      run: () => {
        const res = checkRefundKillSwitch({ env: process.env });
        return { ok: res.status !== RecoveryCheckStatus.FAILED, message: res.message };
      },
    },
    {
      id: "signer_cap_guard_probe",
      run: () => {
        const res = checkSignerCapLimits();
        return { ok: res.status !== RecoveryCheckStatus.FAILED, message: res.message };
      },
    },
  ];

  const report = await verifyIncidentRunbooks({
    rootDir: process.cwd(),
    runbooks: args.runbooks,
    probes,
    actor: { id: "cli-operator", role: "operator" },
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `[Incident Runbook Verifier] status=${report.readinessStatus} runbooks=${report.runbookCount} probes=${report.probeCount} issues=${report.issueCount}`
    );
    for (const issue of report.issues) {
      console.log(`  - [${issue.code}] ${issue.message}`);
    }
  }

  return report.ok ? 0 : 1;
}

if (process.argv[1] && process.argv[1].endsWith("verify-incident-runbooks.mjs")) {
  main().then((code) => process.exit(code));
}
