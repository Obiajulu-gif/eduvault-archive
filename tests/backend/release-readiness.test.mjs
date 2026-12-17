import assert from 'node:assert/strict';
import { test, describe } from 'node:test';
import {
  CheckStatus,
  ReleaseDecision,
  STELLAR_NETWORK_PASSPHRASES,
  checkDeploymentAuthorization,
  checkEnvironmentReadiness,
  checkMigrationReadiness,
  runReleaseSmokeTests,
  checkRollbackReadiness,
  runGateWithRetry,
  checkStellarNetworkReadiness,
  evaluateReleaseReadiness,
} from '../../src/lib/release/releaseReadiness.js';

describe('Release Readiness Checks (Issue #1022)', () => {
  describe('Deployment Authorization Path', () => {
    test('authorizes admin and deployer roles', () => {
      const resAdmin = checkDeploymentAuthorization({ id: 'alice', role: 'admin' });
      assert.equal(resAdmin.status, CheckStatus.PASSED);

      const resDeployer = checkDeploymentAuthorization({ id: 'bob', role: 'deployer' });
      assert.equal(resDeployer.status, CheckStatus.PASSED);

      const resPerm = checkDeploymentAuthorization({ id: 'carol', role: 'engineer', permissions: ['system:release'] });
      assert.equal(resPerm.status, CheckStatus.PASSED);
    });

    test('rejects unauthorized roles or missing actors', () => {
      const resAnon = checkDeploymentAuthorization(null);
      assert.equal(resAnon.status, CheckStatus.FAILED);

      const resLearner = checkDeploymentAuthorization({ id: 'dan', role: 'learner' });
      assert.equal(resLearner.status, CheckStatus.FAILED);
      assert.ok(resLearner.message.includes('not authorized'));
    });
  });

  describe('Environment Readiness Path', () => {
    test('passes when all required env vars are present', () => {
      const env = {
        JWT_SECRET: 'super-secret-key-1234567890',
        NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
      };
      const res = checkEnvironmentReadiness(env);
      assert.equal(res.status, CheckStatus.PASSED);
    });

    test('fails when required secrets are missing', () => {
      const env = {
        NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
      };
      const res = checkEnvironmentReadiness(env);
      assert.equal(res.status, CheckStatus.FAILED);
      assert.ok(res.message.includes('JWT_SECRET'));
    });
  });

  describe('Migration Readiness Path', () => {
    test('passes when all required collections and reversible migrations are present', async () => {
      const mockDb = {
        listCollections: () => ({
          toArray: async () => [
            { name: 'users' },
            { name: 'materials' },
            { name: 'purchases' },
            { name: 'entitlement_cache' },
            { name: 'refunds' },
            { name: 'audit_ledger' },
          ],
        }),
      };

      const res = await checkMigrationReadiness({
        db: mockDb,
        registeredMigrations: [
          { id: 'mig-1', applied: true, reversible: true },
        ],
      });
      assert.equal(res.status, CheckStatus.PASSED);
    });

    test('fails when irreversible migrations are pending', async () => {
      const mockDb = {
        listCollections: () => ({
          toArray: async () => [
            { name: 'users' },
            { name: 'materials' },
            { name: 'purchases' },
            { name: 'entitlement_cache' },
            { name: 'refunds' },
            { name: 'audit_ledger' },
          ],
        }),
      };

      const res = await checkMigrationReadiness({
        db: mockDb,
        registeredMigrations: [
          { id: 'mig-breaking-schema', applied: false, reversible: false },
        ],
      });
      assert.equal(res.status, CheckStatus.FAILED);
      assert.ok(res.message.includes('Irreversible pending migrations'));
    });
  });

  describe('Smoke Tests with Retry Logic', () => {
    test('succeeds on first attempt when canary cycle completes', async () => {
      const store = new Map();
      const mockDb = {
        collection: () => ({
          insertOne: async (doc) => store.set(doc._id, doc),
          findOne: async (query) => store.get(query._id) || null,
          deleteOne: async (query) => store.delete(query._id),
        }),
      };

      const res = await runReleaseSmokeTests({ db: mockDb });
      assert.equal(res.status, CheckStatus.PASSED);
      assert.equal(res.retries, 0);
    });

    test('recovers after transient failure via retry', async () => {
      let callCount = 0;
      const store = new Map();
      const mockDb = {
        collection: () => ({
          insertOne: async (doc) => {
            callCount++;
            if (callCount === 1) {
              throw new Error('Transient socket reset');
            }
            store.set(doc._id, doc);
          },
          findOne: async (query) => store.get(query._id) || null,
          deleteOne: async (query) => store.delete(query._id),
        }),
      };

      const res = await runReleaseSmokeTests({ db: mockDb, maxRetries: 3, retryDelayMs: 10 });
      assert.equal(res.status, CheckStatus.PASSED);
      assert.equal(res.retries, 1);
    });
  });

  describe('Rollback Readiness Path', () => {
    test('passes when fresh verified backup snapshot exists and rehearsal done', () => {
      const twoHoursAgo = new Date(Date.now() - 2 * 3600000).toISOString();
      const res = checkRollbackReadiness({
        lastBackupTimestamp: twoHoursAgo,
        hasRehearsedRollback: true,
      });
      assert.equal(res.status, CheckStatus.PASSED);
    });

    test('fails when no backup timestamp exists', () => {
      const res = checkRollbackReadiness({ lastBackupTimestamp: null });
      assert.equal(res.status, CheckStatus.FAILED);
      assert.ok(res.message.includes('No verified backup'));
    });

    test('warns when backup is stale (>24h)', () => {
      const thirtyHoursAgo = new Date(Date.now() - 30 * 3600000).toISOString();
      const res = checkRollbackReadiness({
        lastBackupTimestamp: thirtyHoursAgo,
        maxBackupAgeHours: 24,
      });
      assert.equal(res.status, CheckStatus.WARNING);
    });
  });

  describe('evaluateReleaseReadiness Orchestrator', () => {
    test('produces PROCEED decision when all criteria pass', async () => {
      const store = new Map();
      const mockDb = {
        listCollections: () => ({
          toArray: async () => [
            { name: 'users' },
            { name: 'materials' },
            { name: 'purchases' },
            { name: 'entitlement_cache' },
            { name: 'refunds' },
            { name: 'audit_ledger' },
          ],
        }),
        collection: () => ({
          insertOne: async (doc) => store.set(doc._id, doc),
          findOne: async (query) => store.get(query._id) || null,
          deleteOne: async (query) => store.delete(query._id),
        }),
      };

      const report = await evaluateReleaseReadiness({
        actor: { id: 'lead-dev', role: 'admin' },
        db: mockDb,
        env: {
          JWT_SECRET: 'test-secret',
          NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
        },
        rollbackOpts: {
          lastBackupTimestamp: new Date().toISOString(),
          hasRehearsedRollback: true,
        },
      });

      assert.equal(report.decision, ReleaseDecision.PROCEED);
      assert.equal(report.summary.failed, 0);
      assert.ok(report.releaseId.startsWith('rel-'));
    });

    test('blocks release if any check fails', async () => {
      const report = await evaluateReleaseReadiness({
        actor: { id: 'unauthorized-user', role: 'guest' },
        db: null,
      });

      assert.equal(report.decision, ReleaseDecision.BLOCKED);
      assert.ok(report.summary.failed > 0);
    });
  });

  describe('Release Readiness Gate Checks (Issue #1271)', () => {
    const validContractId = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

    test('validates Stellar network passphrase alignment and SEP-23 Soroban contract ID', () => {
      const okEnv = checkEnvironmentReadiness({
        JWT_SECRET: 'prod-secret-0123456789',
        NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
        STELLAR_NETWORK_PASSPHRASE: STELLAR_NETWORK_PASSPHRASES.TESTNET,
        NEXT_PUBLIC_SOROBAN_CONTRACT_ID: validContractId,
      });
      assert.equal(okEnv.status, CheckStatus.PASSED);

      // Mismatched passphrase (PUBLIC passphrase on TESTNET) blocks release
      const badPassphrase = checkEnvironmentReadiness({
        JWT_SECRET: 'prod-secret-0123456789',
        NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
        STELLAR_NETWORK_PASSPHRASE: STELLAR_NETWORK_PASSPHRASES.PUBLIC,
      });
      assert.equal(badPassphrase.status, CheckStatus.FAILED);
      assert.ok(badPassphrase.message.includes('passphrase mismatch'));

      // Invalid Soroban contract ID (G-address instead of C-address) blocks release
      const badContract = checkEnvironmentReadiness({
        JWT_SECRET: 'prod-secret-0123456789',
        NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
        NEXT_PUBLIC_SOROBAN_CONTRACT_ID: 'GDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      });
      assert.equal(badContract.status, CheckStatus.FAILED);
      assert.ok(badContract.message.includes('SEP-23 StrKey'));

      // Corrupt CRC16-XModem checksum on a C-prefixed 56-char key is also rejected
      const badChecksumContract = checkEnvironmentReadiness({
        JWT_SECRET: 'prod-secret-0123456789',
        NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
        NEXT_PUBLIC_SOROBAN_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      });
      assert.equal(badChecksumContract.status, CheckStatus.FAILED);
      assert.ok(badChecksumContract.message.includes('CRC16-XModem'));
    });

    test('Stellar RPC getHealth gate passes when healthy and retries transient 503 failures', async () => {
      let calls = 0;
      const mockFetch = async (_url, init) => {
        calls++;
        const body = JSON.parse(init.body);
        assert.equal(body.jsonrpc, '2.0');
        assert.equal(body.method, 'getHealth');
        assert.equal(init.headers['X-Correlation-Id'], 'rel-corr-1271');

        if (calls === 1) {
          return { ok: false, status: 503, async json() { return {}; } };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                status: 'healthy',
                latestLedger: 1234567,
                oldestLedger: 1217287,
                ledgerRetentionWindow: 17280,
              },
            };
          },
        };
      };

      const res = await checkStellarNetworkReadiness({
        rpcUrl: 'https://soroban-testnet.stellar.org',
        network: 'TESTNET',
        contractId: validContractId,
        correlationId: 'rel-corr-1271',
        fetchImpl: mockFetch,
        maxRetries: 3,
        retryDelayMs: 5,
      });

      assert.equal(res.status, CheckStatus.PASSED);
      assert.equal(res.retries, 1);
      assert.equal(res.details.latestLedger, 1234567);
    });

    test('Stellar RPC gate stops immediately on non-retryable 400 error', async () => {
      let calls = 0;
      const res = await checkStellarNetworkReadiness({
        rpcUrl: 'https://soroban-testnet.stellar.org',
        fetchImpl: async () => {
          calls++;
          return { ok: false, status: 400, async json() { return {}; } };
        },
        maxRetries: 3,
        retryDelayMs: 5,
      });

      assert.equal(res.status, CheckStatus.FAILED);
      assert.equal(calls, 1);
    });

    test('fail-closed authorization prevents unauthorized actor from running DB writes or RPC probes', async () => {
      let dbTouched = false;
      let rpcTouched = false;
      const guardedDb = {
        listCollections: () => {
          dbTouched = true;
          return { toArray: async () => [] };
        },
        collection: () => ({
          insertOne: async () => { dbTouched = true; },
          findOne: async () => null,
          deleteOne: async () => {},
        }),
      };

      const report = await evaluateReleaseReadiness({
        actor: { id: 'eve', role: 'learner' },
        db: guardedDb,
        env: { JWT_SECRET: 's', NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET' },
        rollbackOpts: { lastBackupTimestamp: new Date().toISOString(), hasRehearsedRollback: true },
        stellarOpts: {
          rpcUrl: 'https://soroban-testnet.stellar.org',
          fetchImpl: async () => {
            rpcTouched = true;
            return { ok: true, status: 200, async json() { return { result: { status: 'healthy', latestLedger: 1 } }; } };
          },
        },
      });

      assert.equal(report.decision, ReleaseDecision.BLOCKED);
      assert.equal(dbTouched, false);
      assert.equal(rpcTouched, false);
      assert.equal(report.checks.smokeTests.status, CheckStatus.SKIPPED);
      assert.equal(report.checks.stellarNetwork.status, CheckStatus.SKIPPED);
      assert.ok(report.summary.skipped >= 2);
    });

    test('strict mode escalates warnings to BLOCKED and supports custom pluggable gates + rollbackPlan', async () => {
      const store = new Map();
      const mockDb = {
        listCollections: () => ({
          toArray: async () => [
            { name: 'users' },
            { name: 'materials' },
            { name: 'purchases' },
            { name: 'entitlement_cache' },
            { name: 'refunds' },
            { name: 'audit_ledger' },
          ],
        }),
        collection: () => ({
          insertOne: async (doc) => store.set(doc._id, doc),
          findOne: async (q) => store.get(q._id) || null,
          deleteOne: async (q) => store.delete(q._id),
        }),
      };

      const snapshotTs = new Date(Date.now() - 3600_000).toISOString();
      const extraGateResult = await runGateWithRetry(
        async (attempt) => (attempt === 1 ? { status: CheckStatus.FAILED, message: 'warming' } : { status: CheckStatus.PASSED, message: 'warm' }),
        { maxRetries: 2, retryDelayMs: 5 }
      );
      assert.equal(extraGateResult.status, CheckStatus.PASSED);
      assert.equal(extraGateResult.retries, 1);

      const report = await evaluateReleaseReadiness({
        actor: { id: 'rel-eng', role: 'release_engineer' },
        db: mockDb,
        env: { JWT_SECRET: 's', NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET' },
        registeredMigrations: [{ id: 'mig-2026-12', applied: false, reversible: true }],
        rollbackOpts: { lastBackupTimestamp: snapshotTs, hasRehearsedRollback: true },
        extraGates: [
          {
            id: 'ipfsGatewayQuorum',
            run: async () => ({ status: CheckStatus.PASSED, message: 'IPFS quorum 2/2 healthy' }),
          },
        ],
        strictMode: true,
      });

      assert.equal(report.checks.ipfsGatewayQuorum.status, CheckStatus.PASSED);
      assert.equal(report.checks.migrations.status, CheckStatus.WARNING);
      assert.equal(report.decision, ReleaseDecision.BLOCKED);
      assert.equal(report.rollbackPlan.snapshotTimestamp, snapshotTs);
      assert.deepEqual(report.rollbackPlan.reversibleMigrations, ['mig-2026-12']);
    });
  });
});
