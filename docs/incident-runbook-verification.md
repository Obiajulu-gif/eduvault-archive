# Incident Runbook Verification Scripts (#1313)

Operational runbooks degrade silently when referenced CLI scripts move, `package.json` commands are renamed, non-Markdown corruption lands, or safety probes regress. `src/lib/ops/incidentRunbookVerifier.js` and `scripts/verify-incident-runbooks.mjs` provide deterministic, non-destructive verification of EduVault's incident response runbooks.

## CLI Usage

```bash
# Non-destructive verification against default incident runbooks and guard probes
npm run verify:runbooks

# Machine-readable JSON report for CI / release readiness gates
node scripts/verify-incident-runbooks.mjs --dry-run --json
```

## What Is Verified

1. **Structural & Encoding Integrity**: Rejects missing files (`runbook_not_found`) and corrupted/non-Markdown runbooks (`invalid_markdown_format`), plus missing mandatory sections (`missing_required_section`).
2. **Script & Module Targets**: Parses every `scripts/*.(mjs|js|sh)`, `src/*.(mjs|js|ts)`, and `npm run <name>` token from runbooks and verifies each exists in the repository and `package.json` (`missing_script_target`, `missing_module_target`, `missing_npm_script`).
3. **Zero-Secret Guard**: Fails closed with `BLOCKED_UNSAFE` (`unsafe_secret_literal`) if an unredacted Stellar secret seed (`S...`), live API secret, or embedded database password appears inside a runbook.
4. **Executable Safety Probes**: Exercises live non-destructive containment probes (`refund_kill_switch_probe`, `signer_cap_guard_probe`) and custom synthetic probes (`probe_execution_failed`).

## Authorization, Retries, Edge Cases & Rollback

- **Fail-Closed RBAC**: Read-only verification (`verifyIncidentRunbooks`) requires `admin`, `operator`, `auditor`, or `system` role (`401 AUTH_UNAUTHENTICATED` / `403 AUTH_FORBIDDEN`). Attestation persistence and rollback (`executeIncidentRunbookAttestation`, `rollbackIncidentRunbookVerification`) strictly exclude `auditor` and unprivileged roles.
- **Bounded Retries**: Transient file-read, probe, or database I/O errors retry with linear backoff (`maxRetries`, `retryDelayMs`), while non-retryable `AppError` rejections halt immediately.
- **Dry-Run & Automatic Snapshot Rollback**: `executeIncidentRunbookAttestation` defaults to `dryRun: true`, never persists attestations when drift or unsafe violations exist, and captures a pre-run snapshot of `incident_runbook_verifications` so write failures automatically roll back cleanly.
