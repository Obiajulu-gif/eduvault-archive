import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockRequireAdmin = vi.fn();
const mockGetDb = vi.fn();
const mockRetryFailedRefund = vi.fn();
const mockProcessApprovedRefund = vi.fn();

vi.mock('@/lib/api/auth', () => ({
  requireAdmin: (...args) => mockRequireAdmin(...args),
}));

vi.mock('@/lib/mongodb', () => ({
  getDb: (...args) => mockGetDb(...args),
}));

vi.mock('@/lib/refunds/refundWorkflow', () => ({
  retryFailedRefund: (...args) => mockRetryFailedRefund(...args),
  processApprovedRefund: (...args) => mockProcessApprovedRefund(...args),
}));

import { POST } from '../route';
import { verifyReceipt } from '@/lib/backend/idempotencyReceipts';

const REFUND_ID = '64b7f0c2a1b2c3d4e5f60718';
const SECRET = 'route-test-receipt-secret-0123456789';

// In-memory stand-in for the two collections the receipt layer touches.
function makeDb() {
  const collections = new Map();
  const matches = (doc, filter) =>
    Object.entries(filter).every(([k, cond]) =>
      cond && typeof cond === 'object' && '$nin' in cond ? !cond.$nin.includes(doc[k]) : doc[k] === cond);
  const make = () => {
    const docs = new Map();
    const dup = () => Object.assign(new Error('dup'), { code: 11000 });
    return {
      docs,
      findOne: async (f) => [...docs.values()].find((d) => matches(d, f)) ?? null,
      insertOne: async (d) => { if (docs.has(d._id)) throw dup(); docs.set(d._id, { ...d }); },
      deleteOne: async (f) => { const d = [...docs.values()].find((x) => matches(x, f)); if (d) docs.delete(d._id); },
      updateOne: async (f, u, { upsert } = {}) => {
        const d = [...docs.values()].find((x) => matches(x, f));
        if (d) { Object.assign(d, u.$set); for (const [k, n] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + n; return { matchedCount: 1 }; }
        if (!upsert) return { matchedCount: 0 };
        if (docs.has(f._id)) throw dup();
        docs.set(f._id, { _id: f._id, ...u.$set });
        return { matchedCount: 0 };
      },
    };
  };
  return { collection: (name) => { if (!collections.has(name)) collections.set(name, make()); return collections.get(name); } };
}

function request({ key, body = { refundId: REFUND_ID, reason: 'treasury topped up' } } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (key) headers['idempotency-key'] = key;
  return new Request('http://localhost/api/admin/refunds/retry', { method: 'POST', headers, body: JSON.stringify(body) });
}

describe('POST /api/admin/refunds/retry — idempotency receipts (#1286)', () => {
  let db;
  const savedSecret = process.env.IDEMPOTENCY_RECEIPT_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    db = makeDb();
    mockGetDb.mockResolvedValue(db);
    mockRequireAdmin.mockResolvedValue({ sub: 'admin-1', role: 'admin', walletAddress: 'GADMIN' });
    mockProcessApprovedRefund.mockResolvedValue({});
    process.env.IDEMPOTENCY_RECEIPT_SECRET = SECRET;
  });

  afterEach(() => {
    if (savedSecret === undefined) delete process.env.IDEMPOTENCY_RECEIPT_SECRET;
    else process.env.IDEMPOTENCY_RECEIPT_SECRET = savedSecret;
  });

  it('keeps the legacy contract when no idempotency key is sent', async () => {
    mockRetryFailedRefund.mockResolvedValue({ success: true, refund: { _id: REFUND_ID, status: 'approved' } });
    const res = await POST(request());
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ success: true, refund: { _id: REFUND_ID, status: 'approved' } });
    expect(res.headers.get('Idempotency-Receipt')).toBeNull();
  });

  it('keeps the legacy 409 body without a key', async () => {
    mockRetryFailedRefund.mockResolvedValue({ success: false, reason: 'not_in_failed_state' });
    const res = await POST(request());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_in_failed_state' });
  });

  it('issues a signed receipt and replays the original 202 on a duplicate submit', async () => {
    mockRetryFailedRefund
      .mockResolvedValueOnce({ success: true, refund: { _id: REFUND_ID, status: 'approved' } })
      .mockResolvedValueOnce({ success: false, reason: 'not_in_failed_state' });

    const first = await POST(request({ key: 'retry-refund-0001' }));
    const firstBody = await first.json();
    expect(first.status).toBe(202);
    expect(first.headers.get('Idempotency-Replayed')).toBe('false');
    expect(first.headers.get('Idempotency-Receipt')).toBe(firstBody.idempotencyReceipt.receiptId);
    expect(firstBody.idempotencyReceipt).toMatchObject({ operation: 'refund.retry', status: 'completed', idempotencyKey: 'retry-refund-0001' });

    const second = await POST(request({ key: 'retry-refund-0001' }));
    const secondBody = await second.json();
    expect(second.status).toBe(202); // not the 409 the workflow would now return
    expect(second.headers.get('Idempotency-Replayed')).toBe('true');
    expect(secondBody).toEqual(firstBody);

    expect(mockRetryFailedRefund).toHaveBeenCalledTimes(1);
    expect(mockProcessApprovedRefund).toHaveBeenCalledTimes(1);
    expect(mockRetryFailedRefund.mock.calls[0][0].actor).toBe('GADMIN');

    const stored = [...db.collection('idempotency_receipts').docs.values()][0];
    expect(verifyReceipt(stored, { secret: SECRET }).valid).toBe(true);
  });

  it('rejects key reuse with a different payload as a problem+json 409', async () => {
    mockRetryFailedRefund.mockResolvedValue({ success: true, refund: { _id: REFUND_ID } });
    await POST(request({ key: 'retry-refund-0002' }));
    const res = await POST(request({ key: 'retry-refund-0002', body: { refundId: REFUND_ID, reason: 'different' } }));
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect((await res.json()).code).toBe('CONFLICT_IDEMPOTENCY_KEY');
  });

  it('rejects a malformed idempotency key before running the mutation', async () => {
    const res = await POST(request({ key: 'bad key' }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('VALIDATION_FIELD');
    expect(mockRetryFailedRefund).not.toHaveBeenCalled();
  });

  it('fences an outcome-unknown failure: the retry is refused instead of re-run', async () => {
    mockRetryFailedRefund.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    const first = await POST(request({ key: 'retry-refund-0003' }));
    expect(first.status).toBe(500); // legacy behaviour for unexpected errors

    const second = await POST(request({ key: 'retry-refund-0003' }));
    expect(second.status).toBe(502);
    const body = await second.json();
    expect(body.code).toBe('UPSTREAM_OUTCOME_UNKNOWN');
    expect(body.retryable).toBe(false);
    expect(mockRetryFailedRefund).toHaveBeenCalledTimes(1);
  });

  it('still returns 403 for non-admins, without touching the receipt store', async () => {
    mockRequireAdmin.mockResolvedValue(null);
    const res = await POST(request({ key: 'retry-refund-0004' }));
    expect(res.status).toBe(403);
    expect(mockGetDb).not.toHaveBeenCalled();
  });

  it('scopes keys per admin: a second admin reusing a key is not handed the first response', async () => {
    mockRetryFailedRefund.mockResolvedValue({ success: true, refund: { _id: REFUND_ID } });
    await POST(request({ key: 'retry-refund-0005' }));
    mockRequireAdmin.mockResolvedValue({ sub: 'admin-2', role: 'admin' });
    const res = await POST(request({ key: 'retry-refund-0005' }));
    expect(res.headers.get('Idempotency-Replayed')).toBe('false');
    expect(mockRetryFailedRefund).toHaveBeenCalledTimes(2);
  });
});
