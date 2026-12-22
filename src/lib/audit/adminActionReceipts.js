import crypto from 'node:crypto';

/**
 * Audit-Grade Admin Action Receipts (#1310)
 *
 * Produces tamper-evident, hash-chained, HMAC-signed receipts for privileged admin actions
 * with idempotent retry support.
 *
 * Time Complexity: O(K log K) for canonical key sorting (K = payload keys), O(1) for HMAC/SHA-256.
 * Space Complexity: O(K) for canonical serialization.
 */

export class AdminReceiptAuthorizationError extends Error {
  constructor(message = 'Unauthorized admin receipt operation') {
    super(message);
    this.name = 'AdminReceiptAuthorizationError';
    this.code = 'UNAUTHORIZED_ADMIN_RECEIPT';
  }
}

const ALLOWED_ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN']);

export function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalize).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',') + '}';
}

export function assertAdminActor(actor) {
  if (!actor || typeof actor !== 'object' || !ALLOWED_ADMIN_ROLES.has(actor.role)) {
    throw new AdminReceiptAuthorizationError(
      `Actor role "${actor?.role ?? 'unknown'}" is not permitted to issue admin action receipts`
    );
  }
}

export function computeReceiptHashes(corePayload, signingSecret) {
  const canonical = canonicalize(corePayload);
  const payloadHash = crypto.createHash('sha256').update(canonical).digest('hex');
  const signature = crypto.createHmac('sha256', signingSecret).update(payloadHash).digest('hex');
  return { payloadHash, signature };
}

export function verifyAdminReceipt(receipt, signingSecret) {
  if (!receipt || !receipt.payloadHash || !receipt.signature) {
    return { valid: false, reason: 'MISSING_HASH_OR_SIGNATURE' };
  }
  const { payloadHash, signature, ...corePayload } = receipt;
  const expected = computeReceiptHashes(corePayload, signingSecret);

  if (payloadHash !== expected.payloadHash) {
    return { valid: false, reason: 'HASH_MISMATCH' };
  }
  const sigBuf = Buffer.from(signature, 'hex');
  const expBuf = Buffer.from(expected.signature, 'hex');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }
  return { valid: true };
}

export async function issueAdminActionReceipt(
  { action, targetId, reason, metadata = {}, idempotencyKey, previousReceiptHash = 'GENESIS' },
  { actor, signingSecret, store, maxRetries = 2, baseDelayMs = 10 }
) {
  assertAdminActor(actor);
  if (!action || !targetId || !idempotencyKey || !signingSecret) {
    throw new Error('action, targetId, idempotencyKey, and signingSecret are required');
  }

  // Idempotency check
  if (store?.getByIdempotencyKey) {
    const existing = await store.getByIdempotencyKey(idempotencyKey);
    if (existing) {
      return { receipt: existing, idempotentHit: true, attempts: 0 };
    }
  }

  const corePayload = {
    receiptId: crypto.randomUUID(),
    idempotencyKey,
    actorId: actor.id,
    actorRole: actor.role,
    action,
    targetId,
    reason: reason ?? null,
    metadata,
    previousReceiptHash,
    issuedAt: new Date().toISOString(),
  };

  const { payloadHash, signature } = computeReceiptHashes(corePayload, signingSecret);
  const receipt = { ...corePayload, payloadHash, signature };

  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (store?.save) {
        await store.save(receipt);
      }
      return { receipt, idempotentHit: false, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
      }
    }
  }

  throw new Error(`Failed to persist admin receipt after ${maxRetries + 1} attempts: ${lastErr?.message}`);
}
