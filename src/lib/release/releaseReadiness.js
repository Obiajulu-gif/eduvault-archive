/**
 * src/lib/release/releaseReadiness.js
 *
 * Release Readiness Engine for Eduvault Archive (#1022).
 * Verifies database migrations, executes pre-release smoke tests,
 * validates rollback rehearsal states, and enforces deployment authorization.
 */

import { isValidStellarStrKey } from '../security/riskScoring.js';

export const CheckStatus = Object.freeze({
  PASSED: 'PASSED',
  FAILED: 'FAILED',
  WARNING: 'WARNING',
  SKIPPED: 'SKIPPED',
});

export const ReleaseDecision = Object.freeze({
  PROCEED: 'PROCEED',
  BLOCKED: 'BLOCKED',
  REQUIRES_APPROVAL: 'REQUIRES_APPROVAL',
});

export const REQUIRED_COLLECTIONS = Object.freeze([
  'users',
  'materials',
  'purchases',
  'entitlement_cache',
  'refunds',
  'audit_ledger',
]);

export const REQUIRED_ENV_VARS = Object.freeze([
  'JWT_SECRET',
  'NEXT_PUBLIC_STELLAR_NETWORK',
]);

/**
 * Official Stellar network passphrases per Stellar Developer Documentation.
 */
export const STELLAR_NETWORK_PASSPHRASES = Object.freeze({
  PUBLIC: 'Public Global Stellar Network ; September 2015',
  TESTNET: 'Test SDF Network ; September 2015',
  FUTURENET: 'Test SDF Future Network ; October 2022',
  LOCAL: 'Standalone Network ; February 2017',
});

const AUTHORIZED_RELEASE_ROLES = new Set(['admin', 'deployer', 'release_engineer']);
const AUTHORIZED_RELEASE_PERMISSIONS = new Set(['system:migrate', 'system:release']);

/**
 * Validates deployment actor authorization.
 *
 * @param {object} actor - { id, role, permissions }
 * @returns {{ status: string, message: string, details?: object }}
 */
export function checkDeploymentAuthorization(actor) {
  if (!actor || typeof actor !== 'object') {
    return {
      status: CheckStatus.FAILED,
      message: 'Deployment actor missing. Releases must be executed by an authorized operator.',
    };
  }

  const role = (actor.role || '').toLowerCase();
  const permissions = Array.isArray(actor.permissions) ? actor.permissions : [];

  const isAuthorized =
    AUTHORIZED_RELEASE_ROLES.has(role) ||
    permissions.some((p) => AUTHORIZED_RELEASE_PERMISSIONS.has(p));

  if (!isAuthorized) {
    return {
      status: CheckStatus.FAILED,
      message: `Actor "${actor.id || 'anonymous'}" with role "${actor.role || 'none'}" is not authorized for release.`,
      details: { requiredRoles: ['admin', 'deployer', 'release_engineer'] },
    };
  }

  return {
    status: CheckStatus.PASSED,
    message: `Actor "${actor.id || 'operator'}" authorized under role "${role}".`,
  };
}

/**
 * Checks environment configuration readiness.
 *
 * @param {object} env
 * @returns {{ status: string, message: string, details?: object }}
 */
export function checkEnvironmentReadiness(env = process.env) {
  const missing = [];
  for (const key of REQUIRED_ENV_VARS) {
    if (!env[key] || String(env[key]).trim().length === 0) {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    return {
      status: CheckStatus.FAILED,
      message: `Missing required environment variables: ${missing.join(', ')}`,
      details: { missing },
    };
  }

  const network = env.NEXT_PUBLIC_STELLAR_NETWORK;
  if (!Object.prototype.hasOwnProperty.call(STELLAR_NETWORK_PASSPHRASES, network)) {
    return {
      status: CheckStatus.WARNING,
      message: `Unrecognized NEXT_PUBLIC_STELLAR_NETWORK="${network}". Defaulting to TESTNET semantics.`,
    };
  }

  // Validate Stellar network passphrase alignment when explicitly configured
  const configuredPassphrase = env.STELLAR_NETWORK_PASSPHRASE || env.NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE;
  if (configuredPassphrase && configuredPassphrase !== STELLAR_NETWORK_PASSPHRASES[network]) {
    return {
      status: CheckStatus.FAILED,
      message: `Stellar network passphrase mismatch for network "${network}".`,
      details: {
        network,
        expectedPassphrase: STELLAR_NETWORK_PASSPHRASES[network],
      },
    };
  }

  // Validate SEP-23 StrKey format + CRC16-XModem checksum for Soroban contract ID when configured
  const contractId = env.NEXT_PUBLIC_SOROBAN_CONTRACT_ID;
  if (contractId && !isValidStellarStrKey(String(contractId).trim(), ['C'])) {
    return {
      status: CheckStatus.FAILED,
      message: `Invalid NEXT_PUBLIC_SOROBAN_CONTRACT_ID format: expected valid SEP-23 StrKey starting with "C" (CRC16-XModem verified).`,
      details: { contractId: String(contractId).slice(0, 12) + '...' },
    };
  }

  return {
    status: CheckStatus.PASSED,
    message: `Environment configuration verified for network "${network}".`,
  };
}

/**
 * Inspects migration readiness against collection schemas and registered migrations.
 *
 * @param {object} opts
 * @param {object} opts.db - MongoDB instance or mock
 * @param {Array<{ id: string, name: string, applied: boolean, reversible: boolean }>} [opts.registeredMigrations]
 * @returns {Promise<{ status: string, message: string, details?: object }>}
 */
export async function checkMigrationReadiness({ db = null, registeredMigrations = [] }) {
  if (!db) {
    return {
      status: CheckStatus.FAILED,
      message: 'Database connection unavailable for migration inspection.',
    };
  }

  try {
    const collections = await db.listCollections().toArray();
    const existingNames = new Set(collections.map(c => c.name));

    const missingCollections = REQUIRED_COLLECTIONS.filter(c => !existingNames.has(c));
    if (missingCollections.length > 0) {
      return {
        status: CheckStatus.WARNING,
        message: `Schema incomplete: missing collections [${missingCollections.join(', ')}]. Bootstrap or index setup needed.`,
        details: { missingCollections },
      };
    }

    const unapplied = registeredMigrations.filter(m => !m.applied);
    const nonReversible = unapplied.filter(m => !m.reversible);

    if (nonReversible.length > 0) {
      return {
        status: CheckStatus.FAILED,
        message: `Irreversible pending migrations detected: [${nonReversible.map(m => m.id).join(', ')}]. Down-migration required for release safety.`,
        details: { nonReversible: nonReversible.map(m => m.id) },
      };
    }

    if (unapplied.length > 0) {
      return {
        status: CheckStatus.WARNING,
        message: `${unapplied.length} pending migrations ready to apply.`,
        details: { pending: unapplied.map(m => m.id) },
      };
    }

    return {
      status: CheckStatus.PASSED,
      message: 'All database migrations applied and schema verified.',
      details: { activeCollections: existingNames.size },
    };
  } catch (err) {
    return {
      status: CheckStatus.FAILED,
      message: `Migration check failed: ${err.message}`,
    };
  }
}

/**
 * Executes a transient-tolerant smoke test with retry logic.
 *
 * @param {object} opts
 * @param {object} opts.db - MongoDB instance
 * @param {number} [opts.maxRetries=3]
 * @param {number} [opts.retryDelayMs=50]
 * @returns {Promise<{ status: string, message: string, retries: number, durationMs: number }>}
 */
export async function runReleaseSmokeTests({ db = null, maxRetries = 3, retryDelayMs = 50 }) {
  if (!db) {
    return {
      status: CheckStatus.FAILED,
      message: 'Smoke test failed: Database handle is required.',
      retries: 0,
      durationMs: 0,
    };
  }

  const startTime = Date.now();
  let attempt = 0;
  let lastError = null;

  while (attempt < maxRetries) {
    attempt++;
    try {
      const canaryId = `canary-smoke-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const canaryCol = db.collection('_release_canary');

      // Synthetic cycle: insert -> read -> delete
      await canaryCol.insertOne({ _id: canaryId, probeTime: new Date() });
      const read = await canaryCol.findOne({ _id: canaryId });
      if (!read) {
        throw new Error('Read-after-write consistency check failed on canary probe.');
      }
      await canaryCol.deleteOne({ _id: canaryId });

      return {
        status: CheckStatus.PASSED,
        message: 'Smoke test passed: Canary write/read/delete cycle successful.',
        retries: attempt - 1,
        durationMs: Date.now() - startTime,
      };
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, retryDelayMs * attempt));
      }
    }
  }

  return {
    status: CheckStatus.FAILED,
    message: `Smoke test failed after ${maxRetries} attempts: ${lastError?.message}`,
    retries: attempt,
    durationMs: Date.now() - startTime,
  };
}

/**
 * Verifies rollback readiness and backup freshness.
 *
 * @param {object} opts
 * @param {string} [opts.lastBackupTimestamp] - ISO timestamp of latest verified backup
 * @param {number} [opts.maxBackupAgeHours=24]
 * @param {boolean} [opts.hasRehearsedRollback=true]
 * @returns {{ status: string, message: string, details?: object }}
 */
export function checkRollbackReadiness({
  lastBackupTimestamp = null,
  maxBackupAgeHours = 24,
  hasRehearsedRollback = true,
} = {}) {
  if (!lastBackupTimestamp) {
    return {
      status: CheckStatus.FAILED,
      message: 'Rollback verification failed: No verified backup snapshot timestamp found.',
      details: { recommendation: 'Take an automated or manual Mongo snapshot before release.' },
    };
  }

  const backupAgeHours = (Date.now() - new Date(lastBackupTimestamp).getTime()) / (1000 * 60 * 60);

  if (isNaN(backupAgeHours) || backupAgeHours < 0) {
    return {
      status: CheckStatus.FAILED,
      message: 'Invalid backup snapshot timestamp format.',
    };
  }

  if (backupAgeHours > maxBackupAgeHours) {
    return {
      status: CheckStatus.WARNING,
      message: `Latest backup is ${backupAgeHours.toFixed(1)}h old (exceeds target ${maxBackupAgeHours}h).`,
      details: { backupAgeHours, maxBackupAgeHours },
    };
  }

  if (!hasRehearsedRollback) {
    return {
      status: CheckStatus.WARNING,
      message: 'Dry-run rollback rehearsal has not been performed for this release cycle.',
    };
  }

  return {
    status: CheckStatus.PASSED,
    message: `Rollback rehearsal verified. Valid snapshot exists (${backupAgeHours.toFixed(1)}h old).`,
    details: { backupAgeHours, hasRehearsedRollback },
  };
}

/**
 * Generic bounded-retry runner for transient infrastructure readiness gates.
 * Time: O(maxRetries) probes, Space: O(1).
 *
 * @param {Function} gateFn - (attempt: number) => Promise<{ status, message, retryable?, details? }>
 * @param {object} [opts]
 * @param {number} [opts.maxRetries=3]
 * @param {number} [opts.retryDelayMs=50]
 * @returns {Promise<{ status: string, message: string, retries: number, durationMs: number, details?: object }>}
 */
export async function runGateWithRetry(gateFn, { maxRetries = 3, retryDelayMs = 50 } = {}) {
  const attemptsLimit = Math.max(1, Number(maxRetries) || 1);
  const startTime = Date.now();
  let lastError = null;
  let lastResult = null;

  for (let attempt = 1; attempt <= attemptsLimit; attempt++) {
    try {
      const result = await gateFn(attempt);
      if (result.status !== CheckStatus.FAILED || result.retryable === false) {
        return {
          ...result,
          retries: attempt - 1,
          durationMs: Date.now() - startTime,
        };
      }
      lastResult = result;
    } catch (err) {
      lastError = err;
      if (err?.retryable === false) {
        return {
          status: CheckStatus.FAILED,
          message: err.message || 'Gate failed with non-retryable error',
          retries: attempt - 1,
          durationMs: Date.now() - startTime,
        };
      }
    }

    if (attempt < attemptsLimit && retryDelayMs > 0) {
      const backoffMs = retryDelayMs * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }

  if (lastResult) {
    return {
      ...lastResult,
      retries: attemptsLimit - 1,
      durationMs: Date.now() - startTime,
    };
  }

  return {
    status: CheckStatus.FAILED,
    message: `Gate failed after ${attemptsLimit} attempts: ${lastError?.message || 'unknown error'}`,
    retries: attemptsLimit,
    durationMs: Date.now() - startTime,
  };
}

/**
 * Verifies Stellar / Soroban RPC node health via JSON-RPC 2.0 `getHealth`
 * and optional contract ID / passphrase consistency (Issue #1271).
 *
 * @param {object} [opts]
 * @param {string} [opts.rpcUrl]
 * @param {string} [opts.network='TESTNET']
 * @param {string} [opts.contractId]
 * @param {Function} [opts.fetchImpl=globalThis.fetch]
 * @param {string} [opts.correlationId]
 * @param {number} [opts.maxRetries=3]
 * @param {number} [opts.retryDelayMs=50]
 * @returns {Promise<{ status: string, message: string, retries: number, durationMs: number, details?: object }>}
 */
export async function checkStellarNetworkReadiness({
  rpcUrl = null,
  network = 'TESTNET',
  contractId = null,
  fetchImpl = globalThis.fetch,
  correlationId = null,
  maxRetries = 3,
  retryDelayMs = 50,
} = {}) {
  if (contractId && !isValidStellarStrKey(String(contractId).trim(), ['C'])) {
    return {
      status: CheckStatus.FAILED,
      message: `Invalid Soroban contract ID "${String(contractId).slice(0, 12)}...": expected valid SEP-23 StrKey C-address.`,
      retries: 0,
      durationMs: 0,
    };
  }

  if (!rpcUrl) {
    return {
      status: CheckStatus.FAILED,
      message: 'Stellar RPC URL is required for network readiness probe.',
      retries: 0,
      durationMs: 0,
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      status: CheckStatus.FAILED,
      message: 'Fetch implementation unavailable for Stellar RPC health probe.',
      retries: 0,
      durationMs: 0,
    };
  }

  return runGateWithRetry(
    async (attempt) => {
      const headers = {
        'Content-Type': 'application/json',
        'X-Client-Name': 'eduvault-release-gate',
        'X-Attempt': String(attempt),
        ...(correlationId ? { 'X-Correlation-Id': String(correlationId) } : {}),
      };

      const res = await fetchImpl(rpcUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: attempt,
          method: 'getHealth',
        }),
      });

      if (!res || !res.ok) {
        const status = res?.status ?? 0;
        const retryable = status === 429 || status >= 500 || status === 0;
        return {
          status: CheckStatus.FAILED,
          retryable,
          message: `Stellar RPC getHealth returned HTTP ${status}.`,
          details: { rpcUrl, httpStatus: status },
        };
      }

      const payload = await res.json();
      if (payload?.error) {
        return {
          status: CheckStatus.FAILED,
          retryable: false,
          message: `Stellar RPC JSON-RPC error: ${payload.error.message || payload.error.code}`,
          details: { rpcUrl, rpcError: payload.error },
        };
      }

      const result = payload?.result || {};
      if (result.status !== 'healthy') {
        return {
          status: CheckStatus.FAILED,
          retryable: true,
          message: `Stellar RPC reported unhealthy status "${result.status || 'unknown'}".`,
          details: { rpcUrl, network, health: result },
        };
      }

      const latestLedger = Number(result.latestLedger ?? 0);
      if (!Number.isFinite(latestLedger) || latestLedger <= 0) {
        return {
          status: CheckStatus.WARNING,
          message: `Stellar RPC healthy on "${network}" but latestLedger metadata was absent.`,
          details: { rpcUrl, network, health: result },
        };
      }

      return {
        status: CheckStatus.PASSED,
        message: `Stellar RPC healthy on "${network}" at ledger ${latestLedger}.`,
        details: {
          rpcUrl,
          network,
          latestLedger,
          oldestLedger: result.oldestLedger ?? null,
          ledgerRetentionWindow: result.ledgerRetentionWindow ?? null,
          ...(contractId ? { contractId } : {}),
        },
      };
    },
    { maxRetries, retryDelayMs }
  );
}

/**
 * Runs the complete Release Readiness check suite.
 *
 * Fail-closed authorization invariant: if deployment actor authorization fails,
 * side-effecting probes (DB smoke test writes, external Stellar RPC probes, and
 * custom gates) are skipped instead of executed.
 *
 * @param {object} context
 * @param {object} context.actor
 * @param {object} context.db
 * @param {object} [context.env]
 * @param {Array}  [context.registeredMigrations]
 * @param {object} [context.rollbackOpts]
 * @param {object} [context.stellarOpts] - Optional Stellar RPC/contract gate configuration
 * @param {Array}  [context.extraGates] - Optional additional pluggable gate definitions
 * @param {boolean} [context.strictMode=false]
 * @returns {Promise<object>} Complete Release Readiness Report
 */
export async function evaluateReleaseReadiness({
  actor,
  db,
  env = process.env,
  registeredMigrations = [],
  rollbackOpts = {},
  stellarOpts = null,
  extraGates = [],
  strictMode = false,
}) {
  const timestamp = new Date().toISOString();
  const releaseId = `rel-${Date.now()}`;

  const authCheck = checkDeploymentAuthorization(actor);
  const envCheck = checkEnvironmentReadiness(env);
  const rollbackCheck = checkRollbackReadiness(rollbackOpts);

  let migrationCheck;
  let smokeCheck;
  if (authCheck.status === CheckStatus.FAILED) {
    // Fail-closed: never execute DB writes or external probes for unauthorized actors
    migrationCheck = {
      status: CheckStatus.SKIPPED,
      message: 'Skipped: deployment actor failed authorization gate.',
    };
    smokeCheck = {
      status: CheckStatus.SKIPPED,
      message: 'Skipped: deployment actor failed authorization gate.',
      retries: 0,
      durationMs: 0,
    };
  } else {
    migrationCheck = await checkMigrationReadiness({ db, registeredMigrations });
    smokeCheck = await runReleaseSmokeTests({ db });
  }

  const checks = {
    authorization: authCheck,
    environment: envCheck,
    migrations: migrationCheck,
    smokeTests: smokeCheck,
    rollback: rollbackCheck,
  };

  if (stellarOpts) {
    if (authCheck.status === CheckStatus.FAILED) {
      checks.stellarNetwork = {
        status: CheckStatus.SKIPPED,
        message: 'Skipped: deployment actor failed authorization gate.',
        retries: 0,
        durationMs: 0,
      };
    } else {
      checks.stellarNetwork = await checkStellarNetworkReadiness({
        network: env?.NEXT_PUBLIC_STELLAR_NETWORK || 'TESTNET',
        contractId: env?.NEXT_PUBLIC_SOROBAN_CONTRACT_ID || null,
        ...stellarOpts,
      });
    }
  }

  if (Array.isArray(extraGates) && extraGates.length > 0) {
    for (const gate of extraGates) {
      if (!gate || typeof gate.id !== 'string' || typeof gate.run !== 'function') {
        continue;
      }
      if (authCheck.status === CheckStatus.FAILED) {
        checks[gate.id] = {
          status: CheckStatus.SKIPPED,
          message: 'Skipped: deployment actor failed authorization gate.',
        };
      } else {
        checks[gate.id] = await runGateWithRetry(
          (attempt) => gate.run({ actor, db, env, attempt }),
          {
            maxRetries: gate.maxRetries ?? 1,
            retryDelayMs: gate.retryDelayMs ?? 25,
          }
        );
      }
    }
  }

  let passed = 0;
  let failed = 0;
  let warnings = 0;
  let skipped = 0;

  for (const check of Object.values(checks)) {
    if (check.status === CheckStatus.PASSED) passed++;
    else if (check.status === CheckStatus.FAILED) failed++;
    else if (check.status === CheckStatus.WARNING) warnings++;
    else if (check.status === CheckStatus.SKIPPED) skipped++;
  }

  let decision = ReleaseDecision.PROCEED;
  if (failed > 0) {
    decision = ReleaseDecision.BLOCKED;
  } else if (warnings > 0) {
    decision = strictMode ? ReleaseDecision.BLOCKED : ReleaseDecision.REQUIRES_APPROVAL;
  }

  const reversiblePending = registeredMigrations
    .filter((m) => !m.applied && m.reversible)
    .map((m) => m.id);

  return {
    releaseId,
    timestamp,
    strictMode,
    actor: {
      id: actor?.id || 'unknown',
      role: actor?.role || 'none',
    },
    decision,
    summary: {
      total: Object.keys(checks).length,
      passed,
      failed,
      warnings,
      skipped,
    },
    rollbackPlan: {
      snapshotTimestamp: rollbackOpts?.lastBackupTimestamp || null,
      rehearsed: rollbackOpts?.hasRehearsedRollback !== false,
      reversibleMigrations: reversiblePending,
    },
    checks,
  };
}
