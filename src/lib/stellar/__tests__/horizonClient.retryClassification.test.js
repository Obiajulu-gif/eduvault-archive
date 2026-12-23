import { describe, expect, it, vi } from 'vitest';

// test/setup-vitest.js globally mocks horizonClient; this suite needs the real module.
vi.unmock('@/lib/stellar/horizonClient');

const { isTransientError } = await import('@/lib/stellar/horizonClient');

const http = (status, data) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });
const net = (code) => Object.assign(new Error(code), { code });

// Issue #1280: the Horizon failover decision now delegates to the shared
// retry classifier. These cases pin the previous behaviour and the deliberate
// widening documented in docs/retry-classification-and-idempotency-receipts.md.
describe('horizonClient.isTransientError (#1280)', () => {
  it('preserves every case the old heuristic failed over on', () => {
    for (const error of [http(429), http(502), http(503), http(504), net('ECONNRESET'), net('ECONNREFUSED'), net('ETIMEDOUT')]) {
      expect(isTransientError(error)).toBe(true);
    }
    expect(isTransientError(new Error('Horizon request timed out (8000ms) for https://h'))).toBe(true);
    expect(isTransientError(new Error('network error'))).toBe(true);
    expect(isTransientError(new Error('socket hang up'))).toBe(true);
  });

  it('also fails over on 500, DNS failures and undici socket errors', () => {
    for (const error of [http(500), net('EAI_AGAIN'), net('ENOTFOUND'), net('UND_ERR_SOCKET')]) {
      expect(isTransientError(error)).toBe(true);
    }
  });

  it('does not fail over on definitive rejections or bad credentials', () => {
    expect(isTransientError(http(400, { extras: { result_codes: { transaction: 'tx_failed' } } }))).toBe(false);
    // tx_bad_seq needs a rebuilt envelope — another node would reject it too.
    expect(isTransientError(http(400, { extras: { result_codes: { transaction: 'tx_bad_seq' } } }))).toBe(false);
    expect(isTransientError(http(404))).toBe(false);
    expect(isTransientError(http(401))).toBe(false);
    expect(isTransientError(new TypeError('x is undefined'))).toBe(false);
  });
});
