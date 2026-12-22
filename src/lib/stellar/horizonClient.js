import { Horizon } from '@stellar/stellar-sdk';
import { HORIZON_URL, isMainnet } from '@/lib/config/chain';
import logger from '@/lib/logger';
import { getSandboxTransactionStatus, getSandboxTrustline, isSandboxMode } from '@/lib/sandbox/adapters';
import { classifyThirdPartyFailure } from '@/lib/resilience/retryClassification';

// Primary URL from config; fallback list ordered by preference.
const PRIMARY_URL = HORIZON_URL;

const FALLBACK_URLS = isMainnet
  ? [
      'https://horizon.stellar.org',
      'https://horizon.stellar.lobstr.co',
    ]
  : [
      'https://horizon-testnet.stellar.org',
    ];

// Gather any extra endpoints defined in env (space or comma separated).
const EXTRA_FALLBACKS = (process.env.STELLAR_HORIZON_FALLBACKS || '')
  .split(/[\s,]+/)
  .map((u) => u.trim())
  .filter(Boolean);

const ALL_ENDPOINTS = [
  PRIMARY_URL,
  ...EXTRA_FALLBACKS,
  ...FALLBACK_URLS,
].filter((url, idx, arr) => url && arr.indexOf(url) === idx);

const DEFAULT_TIMEOUT_MS = Number(process.env.STELLAR_HORIZON_TIMEOUT_MS || 8000);
const DEFAULT_RETRIES = Number(process.env.STELLAR_HORIZON_RETRIES || 2);

function buildServer(url) {
  return new Horizon.Server(url, { allowHttp: url.startsWith('http://') });
}

/**
 * Whether to fail over to the next Horizon node (Issue #1280).
 *
 * Delegates to the shared third-party retry classifier. Every call routed
 * through `withFailover` is idempotent from Horizon's point of view: reads,
 * and resubmission of the *same* signed envelope (same hash + sequence
 * number, so Stellar applies it at most once). A definitive rejection such as
 * `tx_bad_seq` is retryable only after rebuilding the envelope, which another
 * node cannot do for us, so it is surfaced to the caller instead.
 */
export function isTransientError(error) {
  const classification = classifyThirdPartyFailure(error, {
    provider: 'horizon',
    operation: 'withFailover',
    idempotent: true,
  });
  return classification.retryable && classification.reason !== 'definitive_rejection_rebuild';
}

async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Horizon request timed out (${ms}ms) for ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute `fn(server)` against each endpoint in order, switching to the next
 * node on connection or timeout errors. Logs each failover so operators can
 * triage node health from the dashboard alerts.
 *
 * @param {(server: Horizon.Server) => Promise<T>} fn
 * @param {{ timeoutMs?: number, retries?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function withFailover(fn, { timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES } = {}) {
  const errors = [];

  for (let attempt = 0; attempt <= retries; attempt++) {
    const url = ALL_ENDPOINTS[attempt % ALL_ENDPOINTS.length];
    const server = buildServer(url);

    try {
      const result = await withTimeout(fn(server), timeoutMs, url);

      if (attempt > 0) {
        logger.info({ failoverUrl: url, attempt }, 'Horizon failover succeeded');
      }
      return result;
    } catch (err) {
      errors.push({ url, message: err.message });

      if (!isTransientError(err)) {
        logger.warn({ url, err: err.message }, 'Horizon non-transient error — not failing over');
        throw err;
      }

      logger.warn(
        { primaryUrl: ALL_ENDPOINTS[0], failoverUrl: url, attempt, err: err.message },
        'Horizon connection drop detected — switching to next node'
      );
    }
  }

  const summary = errors.map((e) => `${e.url}: ${e.message}`).join(' | ');
  throw new Error(`All Horizon endpoints failed after ${retries + 1} attempts. Errors: ${summary}`);
}

/**
 * Convenience wrapper: load a Stellar account with failover support.
 *
 * @param {string} publicKey
 * @returns {Promise<Horizon.AccountResponse>}
 */
export async function loadAccount(publicKey) {
  return withFailover((server) => server.loadAccount(publicKey));
}

/**
 * Submit a signed transaction with failover support.
 *
 * @param {import('@stellar/stellar-sdk').Transaction} transaction
 * @returns {Promise<Horizon.HorizonApi.SubmitTransactionResponse>}
 */
export async function submitTransaction(transaction) {
  return withFailover((server) => server.submitTransaction(transaction));
}

/**
 * Fetch fee statistics from the primary Horizon endpoint.
 * Used by surge pricing detection (issue #385).
 *
 * @returns {Promise<Horizon.HorizonApi.FeeStatsResponse>}
 */
export async function fetchFeeStats() {
  return withFailover((server) => server.feeStats());
}

/**
 * Resolve a transaction hash to its on-chain confirmation status by querying
 * Horizon with failover support. Used by the asynchronous payment
 * reconciliation job (issue #418) to grant access once a pending payment lands.
 *
 * @param {string} hash - Stellar transaction hash.
 * @returns {Promise<'confirmed'|'failed'|'pending'|'not_found'>}
 *   - 'confirmed'  transaction is in the ledger and succeeded
 *   - 'failed'     transaction is in the ledger but did not succeed
 *   - 'pending'    not yet visible on Horizon (still awaiting inclusion)
 *   - 'not_found'  no hash supplied
 */
export async function getTransactionStatus(hash) {
  if (isSandboxMode()) return getSandboxTransactionStatus(hash);
  if (!hash) return 'not_found';

  try {
    const tx = await withFailover((server) => server.transactions().transaction(hash).call());
    return tx?.successful ? 'confirmed' : 'failed';
  } catch (err) {
    const status = err?.response?.status ?? err?.status;
    // Horizon returns 404 until the transaction is included in a ledger.
    // Treat that as "still pending" so the next polling run re-checks it.
    if (status === 404) return 'pending';
    throw err;
  }
}

/**
 * Return the list of all configured Horizon endpoints (primary + fallbacks)
 * for diagnostics / health checks.
 */
export function getConfiguredEndpoints() {
  return [...ALL_ENDPOINTS];
}

/**
 * Fetch a ledger's canonical hash by sequence number, for reorg detection
 * (#469). Soroban RPC's `getEvents` does not return ledger hashes, only
 * sequence numbers, so the indexer supplements it with this Horizon lookup
 * whenever it needs to confirm a previously-checkpointed ledger hasn't been
 * replaced by a chain reorganization.
 *
 * @param {number} sequence
 * @returns {Promise<{ sequence: number, hash: string } | null>} null if the
 *   ledger is not found (e.g. already outside Horizon's retention window).
 */
export async function getLedgerBySequence(sequence) {
  try {
    return await withFailover(async (server) => {
      const ledger = await server.ledgers().ledger(sequence).call();
      return { sequence: ledger.sequence, hash: ledger.hash };
    });
  } catch (error) {
    if (error?.response?.status === 404) return null;
    throw error;
  }
}

/**
 * Fetch current network fee statistics from Horizon endpoint /fee_stats.
 * @returns {Promise<Object>} Fee statistics object
 */
export async function getFeeStats() {
  try {
    const response = await fetch(`${HORIZON_URL}/fee_stats`, {
      headers: {
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch fee stats: ${response.statusText}`);
    }

    const data = await response.json();
    return data;
  } catch (error) {
    console.error("Error fetching Stellar fee stats:", error);
    // Fallback to minimal defaults in case of error
    return {
      fee_charged: {
        min: "100",
        p10: "100",
        p20: "100",
        p30: "100",
        p40: "100",
        p50: "100",
        p60: "100",
        p70: "100",
        p80: "100",
        p90: "100",
        p95: "100",
        p99: "100",
        max: "100",
      },
    };
  }
}

/**
 * Calculate optimal base fee rates based on network congestion.
 * @param {Object} feeStats - The fee statistics object from getFeeStats
 * @returns {Object} Optimal fee rates { low, medium, high } in stroops
 */
export function calculateOptimalFees(feeStats) {
  const p10 = parseInt(feeStats.fee_charged?.p10 || "100", 10);
  const p50 = parseInt(feeStats.fee_charged?.p50 || "100", 10);
  const p95 = parseInt(feeStats.fee_charged?.p95 || "100", 10);

  return {
    low: String(Math.max(100, p10)),
    medium: String(Math.max(100, p50)),
    high: String(Math.max(100, p95)),
  };
}

/**
 * Get the dynamic optimal fee for a given priority tier.
 * @param {'low' | 'medium' | 'high'} tier - Priority tier
 * @returns {Promise<string>} Base fee string in stroops
 */
export async function getDynamicBaseFee(tier = 'medium') {
  const feeStats = await getFeeStats();
  const optimalFees = calculateOptimalFees(feeStats);

  return optimalFees[tier] || optimalFees.medium;
}

/**
 * Measure RPC node latency for Horizon server endpoints.
 * @param {string} [endpointUrl]
 * @returns {Promise<{ url: string, latencyMs: number | null, isOnline: boolean, status: 'green'|'yellow'|'red' }>}
 */
export async function measureNodeLatency(endpointUrl = PRIMARY_URL) {
  const start = Date.now();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(`${endpointUrl.replace(/\/$/, '')}/fee_stats`, {
      method: 'GET',
      signal: controller.signal,
      headers: { 'Accept': 'application/json' },
    });
    clearTimeout(timeoutId);
    
    if (!response.ok) {
      return { url: endpointUrl, latencyMs: null, isOnline: false, status: 'red' };
    }
    
    const latencyMs = Date.now() - start;
    let status = 'green';
    if (latencyMs >= 800) {
      status = 'red';
    } else if (latencyMs >= 300) {
      status = 'yellow';
    }

    return { url: endpointUrl, latencyMs, isOnline: true, status };
  } catch {
    return { url: endpointUrl, latencyMs: null, isOnline: false, status: 'red' };
  }
}

const KNOWN_USDC_ISSUERS = {
  testnet: 'GBBD47IF6LWK7P7MDEVSCWRZDPOVPOFWLYERWFBN4JSE3OUQTISLV5EX',
  mainnet: 'GA5ZSEJYB37JDD5G3LYVYF77RD7QFGHSXPJNKXJFUMIVYQ33HE6IGM4Y',
};

/**
 * Resolve the canonical issuer for a non-native asset code from configured/
 * known issuers. Returns null for the native asset (XLM has no issuer).
 * Centralizes the fallback chain used by trustline checks and refund payouts
 * so neither path can accidentally mint against the wrong (or a made-up)
 * issuer account.
 *
 * @param {string} assetCode
 * @param {string} [issuerAddress] - explicit override, if the caller already knows it
 * @returns {string|null}
 */
export function resolveAssetIssuer(assetCode, issuerAddress) {
  if (assetCode === 'XLM') return null;
  return (
    issuerAddress ||
    process.env.NEXT_PUBLIC_USDC_ISSUER ||
    KNOWN_USDC_ISSUERS[isMainnet ? 'mainnet' : 'testnet']
  );
}

export function buildTrustlineInstructions(assetCode, issuer) {
  return {
    message: `Your wallet does not have an active trustline for ${assetCode}.`,
    steps: [
      `Open your Stellar wallet and add ${assetCode} as a trusted asset before retrying checkout.`,
      `Issuer: ${issuer}`,
      'After the trustline is active, return to EduVault and submit the payment again.',
    ],
    assetCode,
    issuer,
    helpUrl: isMainnet
      ? 'https://accountviewer.stellar.org/'
      : 'https://laboratory.stellar.org/',
  };
}

/**
 * Check whether an account holds an active trustline for the specified asset.
 * Returns { hasTrustline, balance?, issuer? } on success.
 *
 * @param {string} publicKey  – Stellar G… address
 * @param {string} assetCode  – e.g. 'USDC'
 * @param {string} [issuerAddress] – asset issuer; resolved from env if omitted
 * @returns {Promise<{ hasTrustline: boolean, balance?: string, issuer?: string }>}
 */
export async function checkBuyerTrustline(publicKey, assetCode, issuerAddress) {
  if (isSandboxMode()) return getSandboxTrustline(assetCode, issuerAddress);
  if (assetCode === 'XLM') {
    const account = await loadAccount(publicKey);
    const nativeBalance = account.balances.find((b) => b.asset_type === 'native');
    return { hasTrustline: true, balance: nativeBalance?.balance ?? '0', issuer: null };
  }

  const issuer = resolveAssetIssuer(assetCode, issuerAddress);

  const account = await loadAccount(publicKey);
  const trustline = account.balances.find(
    (b) => b.asset_type !== 'native' && b.asset_code === assetCode && b.asset_issuer === issuer,
  );

  if (!trustline) {
    logger.info(
      { publicKey, assetCode, issuer },
      'Buyer missing trustline for asset'
    );
    return {
      hasTrustline: false,
      issuer,
      instructions: buildTrustlineInstructions(assetCode, issuer),
    };
  }

  return { hasTrustline: true, balance: trustline.balance, issuer };
}

// ---------------------------------------------------------------------------
// Node latency measurement (issue #355)
// ---------------------------------------------------------------------------

export const LATENCY_THRESHOLDS = { green: 300, yellow: 800 };

/**
 * Classify a measured latency into a traffic-light status.
 *
 * @param {number|null} latencyMs - measured latency, or null when the
 *   request failed or timed out.
 * @returns {'green'|'yellow'|'red'}
 *   green  < 300ms, yellow 300–800ms, red > 800ms or unreachable.
 */
export function classifyLatency(latencyMs) {
  if (latencyMs === null || !Number.isFinite(latencyMs)) return 'red';
  if (latencyMs < LATENCY_THRESHOLDS.green) return 'green';
  if (latencyMs <= LATENCY_THRESHOLDS.yellow) return 'yellow';
  return 'red';
}

/**
 * Measure round-trip latency to a Horizon node with a single lightweight
 * request to its root document. Returns null latency when the node is
 * unreachable or slower than `timeoutMs`, so callers can render a
 * disconnected state instead of hanging.
 *
 * @param {{ url?: string, timeoutMs?: number, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<{ url: string, latencyMs: number|null, status: 'green'|'yellow'|'red' }>}
 */
export async function measureHorizonLatency({
  url = PRIMARY_URL,
  timeoutMs = 5000,
  fetchImpl = typeof fetch !== 'undefined' ? fetch : undefined,
} = {}) {
  if (!fetchImpl) return { url, latencyMs: null, status: 'red' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      return { url, latencyMs: null, status: 'red' };
    }
    const latencyMs = Date.now() - startedAt;
    return { url, latencyMs, status: classifyLatency(latencyMs) };
  } catch {
    return { url, latencyMs: null, status: 'red' };
  } finally {
    clearTimeout(timer);
  }
}
