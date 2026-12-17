/**
 * Dependency outage fallback behavior — Issue #1237
 *
 * Covers:
 * - Stellar RPC `getHealth` ledger-lag detection & multi-endpoint failover probing
 * - Stellar RPC `sendTransaction` status classification (TRY_AGAIN_LATER vs PENDING/DUPLICATE/ERROR)
 * - Authorization-first boundary enforcement (401/403 never masked by fallback)
 * - Per-dependency O(1) circuit breaker fast-fail + half-open probe recovery
 * - Non-critical `onFallback` degraded data vs Tier-1 critical fail-closed blocking
 * - Capped exponential backoff & terminal error short-circuiting
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { SERVICE_STATE } from '../../src/lib/fallback.js';
import {
  DEPENDENCY_STATUS,
  checkStellarDependency,
} from '../../src/lib/health/dependencyChecker.js';
import {
  DependencyFallbackAuthError,
  classifyDependencyError,
  createOutageCircuit,
  decideOperation,
  runWithFallback,
} from '../../src/lib/degradation/dependencyFallbackPlanner.js';

const noSleep = async () => {};
const STELLAR_ENV = {
  NEXT_PUBLIC_STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
  NEXT_PUBLIC_HORIZON_URL: 'https://horizon-testnet.stellar.org',
};

describe('#1237 — Stellar RPC getHealth lag & multi-endpoint failover', () => {
  test('reports DEGRADED when Soroban RPC latestLedgerCloseTime lags beyond threshold', async () => {
    const fixedNow = new Date('2026-12-17T12:00:00Z');
    const staleCloseTime = Math.floor(fixedNow.getTime() / 1000) - 180; // 3 min lag
    const res = await checkStellarDependency({
      env: STELLAR_ENV,
      now: () => fixedNow,
      maxLedgerLagSeconds: 60,
      horizonServer: { root: async () => ({ horizon_version: '2.0' }) },
      rpcServer: { getHealth: async () => ({ status: 'healthy', latestLedger: 5000, latestLedgerCloseTime: String(staleCloseTime) }) },
    });
    assert.equal(res.status, DEPENDENCY_STATUS.DEGRADED);
    assert.equal(res.ledgerLagSeconds, 180);
    assert.match(res.message, /lagging/i);
  });

  test('fails over to healthy fallback RPC when primary is lagging or unreachable', async () => {
    const fixedNow = new Date('2026-12-17T12:00:00Z');
    const freshCloseTime = Math.floor(fixedNow.getTime() / 1000) - 5;
    const res = await checkStellarDependency({
      env: STELLAR_ENV,
      now: () => fixedNow,
      maxLedgerLagSeconds: 60,
      horizonServer: { root: async () => ({ horizon_version: '2.0' }) },
      rpcServer: { getHealth: async () => { throw new Error('503 upstream timeout'); } },
      fallbackRpcServers: [
        { getHealth: async () => ({ status: 'healthy', latestLedger: 5100, latestLedgerCloseTime: String(freshCloseTime) }) },
      ],
    });
    assert.equal(res.status, DEPENDENCY_STATUS.DEGRADED);
    assert.equal(res.failoverActive, true);
    assert.equal(res.latestLedger, 5100);
  });
});

describe('#1237 — Stellar & HTTP error classification', () => {
  test('classifies Stellar RPC sendTransaction statuses accurately', () => {
    assert.deepEqual(classifyDependencyError({ rpcStatus: 'TRY_AGAIN_LATER' }), {
      retryable: true,
      category: 'stellar_try_again_later',
      pollInstead: false,
    });
    assert.deepEqual(classifyDependencyError({ rpcStatus: 'PENDING' }), {
      retryable: false,
      category: 'stellar_pending',
      pollInstead: true,
    });
    assert.deepEqual(classifyDependencyError({ rpcStatus: 'DUPLICATE' }), {
      retryable: false,
      category: 'stellar_duplicate',
      pollInstead: true,
    });
    assert.deepEqual(classifyDependencyError({ rpcStatus: 'ERROR' }), {
      retryable: false,
      category: 'stellar_terminal_error',
      pollInstead: false,
    });
  });

  test('never retries Stellar PENDING/DUPLICATE or HTTP 400/401/403', async () => {
    const decision = decideOperation('pinata', 'download_content', { state: SERVICE_STATE.DEGRADED });
    let calls = 0;

    const pendingRes = await runWithFallback(
      decision,
      async () => {
        calls += 1;
        const err = new Error('tx already pending');
        err.rpcStatus = 'DUPLICATE';
        throw err;
      },
      { attempts: 4, sleep: noSleep },
    );
    assert.equal(calls, 1, 'DUPLICATE must never be re-submitted');
    assert.equal(pendingRes.pollRequired, true);
    assert.equal(pendingRes.errorCategory, 'stellar_duplicate');

    calls = 0;
    const badReqRes = await runWithFallback(
      decision,
      async () => {
        calls += 1;
        const err = new Error('bad request');
        err.status = 400;
        throw err;
      },
      { attempts: 4, sleep: noSleep },
    );
    assert.equal(calls, 1, 'HTTP 400 must not be retried');
    assert.equal(badReqRes.ok, false);
  });
});

describe('#1237 — Authorization boundary, circuit breaker, and non-critical fallback', () => {
  test('enforces authorization BEFORE checking dependency availability or invoking fallback', async () => {
    const blockedDecision = decideOperation('mongodb', 'write_purchase', { state: SERVICE_STATE.UNAVAILABLE });
    let fallbackCalled = false;

    await assert.rejects(
      () => runWithFallback(blockedDecision, async () => 'ok', {
        actor: null,
        requiredPermission: 'purchase:create',
        onFallback: async () => { fallbackCalled = true; return 'cached'; },
      }),
      (err) => err instanceof DependencyFallbackAuthError && err.status === 401
    );

    await assert.rejects(
      () => runWithFallback(blockedDecision, async () => 'ok', {
        actor: { id: 'u1', role: 'learner' },
        requiredPermission: 'operations:override',
        onFallback: async () => { fallbackCalled = true; return 'cached'; },
      }),
      (err) => err instanceof DependencyFallbackAuthError && err.status === 403
    );

    assert.equal(fallbackCalled, false);
  });

  test('non-critical degraded operation serves onFallback data; critical operation never falls back to ok:true', async () => {
    const readDecision = decideOperation('pinata', 'download_content', { state: SERVICE_STATE.DEGRADED });
    const readRes = await runWithFallback(
      readDecision,
      async () => { const e = new Error('504 gateway timeout'); e.status = 504; throw e; },
      {
        attempts: 2,
        baseDelayMs: 50,
        maxDelayMs: 60,
        sleep: noSleep,
        onFallback: async () => ({ gateway: 'public-ipfs-replica', cid: 'bafy123' }),
      },
    );
    assert.equal(readRes.ok, true);
    assert.equal(readRes.degraded, true);
    assert.equal(readRes.fromFallback, true);
    assert.equal(readRes.result.gateway, 'public-ipfs-replica');

    // Critical financial mutation must fail closed even if onFallback is passed
    const criticalDecision = decideOperation('stellar', 'purchase', { state: SERVICE_STATE.UNAVAILABLE });
    let criticalFallbackCalled = false;
    const criticalRes = await runWithFallback(
      criticalDecision,
      async () => 'should-not-run',
      { onFallback: async () => { criticalFallbackCalled = true; return 'unsafe'; } },
    );
    assert.equal(criticalRes.ok, false);
    assert.equal(criticalFallbackCalled, false);
  });

  test('circuit breaker opens after failureThreshold, fast-fails to fallback, and closes on half-open probe success', async () => {
    let clock = 1_000_000;
    const circuit = createOutageCircuit({ failureThreshold: 2, recoveryWindowMs: 5_000, now: () => clock });
    const decision = decideOperation('pinata', 'download_content', { state: SERVICE_STATE.DEGRADED });
    let handlerCalls = 0;

    // 2 transient failures open the circuit
    await runWithFallback(
      decision,
      async () => { handlerCalls += 1; const e = new Error('503'); e.status = 503; throw e; },
      { attempts: 2, sleep: noSleep, circuit },
    );
    assert.equal(circuit.state, 'open');
    assert.equal(handlerCalls, 2);

    // While open, fast-fails without calling handler and serves fallback
    const fastFail = await runWithFallback(
      decision,
      async () => { handlerCalls += 1; return 'live'; },
      { circuit, onFallback: async () => ({ cached: true }) },
    );
    assert.equal(handlerCalls, 2, 'handler must not run while circuit is open');
    assert.equal(fastFail.circuitOpen, true);
    assert.equal(fastFail.fromFallback, true);

    // Advance past recoveryWindowMs: half-open probe succeeds and closes circuit
    clock += 5_001;
    const recovered = await runWithFallback(
      decision,
      async () => { handlerCalls += 1; return 'live-recovered'; },
      { circuit },
    );
    assert.equal(recovered.ok, true);
    assert.equal(recovered.result, 'live-recovered');
    assert.equal(circuit.state, 'closed');
  });
});
