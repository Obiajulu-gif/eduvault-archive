/**
 * Idempotency receipts for high-risk mutations (Issue #1286).
 *
 * `withIdempotency` (./idempotency.js) already guarantees a key's handler runs
 * at most once while its record lives. Receipts add what high-risk mutations
 * (refund approval, payouts, ownership transfer, ...) still lacked:
 *
 *   1. Actor + operation scoping. Raw idempotency keys are global; two callers
 *      who pick the same key would collide, and the second would be handed the
 *      first caller's stored response. Receipts derive the storage key from
 *      (operation, actorId, key), so keys are private to their owner.
 *   2. Authorization before lookup. The caller is authenticated and checked
 *      for the operation's permission *before* any stored outcome is read, so
 *      an unauthorized caller cannot probe for or replay someone's result.
 *   3. A signed, verifiable receipt. Every executed mutation yields a receipt
 *      (HMAC-SHA256 over its canonical fields) the client can keep as proof
 *      of what happened and when; replays return the same receipt.
 *   4. Outcome-unknown fencing. If the handler fails with a third-party error
 *      classified `ambiguous` (Issue #1280: e.g. a provider timeout after the
 *      request was sent), the key is locked in `outcome_unknown` and further
 *      retries are refused with UPSTREAM_OUTCOME_UNKNOWN — instead of the
 *      default "failed → retry" path that could apply the mutation twice. An
 *      operator resolves it via `resolveOutcomeUnknownReceipt` after
 *      reconciling with the provider.
 *   5. Longer retention. Receipts outlive the 24h idempotency record (default
 *      7 days) so late client retries still replay instead of re-executing.
 *
 * Receipt lifecycle:
 *
 *   (none) ──execute ok──────────────▶ completed ──retry──▶ replay (same receipt)
 *     │  ──execute fails, retryable──▶ failed ─────retry──▶ execute again
 *     │  ──execute fails, ambiguous──▶ outcome_unknown ──retry──▶ refused
 *     │                                   │ operator: not_applied ─▶ superseded ─▶ execute again
 *     │                                   │ operator: applied ─────▶ completed (operator-supplied response)
 *
 * Storage: `idempotency_receipts`, `_id` = scoped key hash. Recommended
 * indexes (created by operators, not at runtime):
 *   { receiptId: 1 } unique
 *   { expiresAt: 1 } with expireAfterSeconds: 0  (TTL cleanup)
 */

import crypto from "node:crypto";
import { AppError } from "../errors/AppError.js";
import { hasPermission } from "../auth/permissions.js";
import { hashPayload, withIdempotency } from "./idempotency.js";
import {
  RECONCILIATION_OUTCOMES,
  authorizeAmbiguousRetry,
  classifyThirdPartyFailure,
} from "../resilience/retryClassification.js";

export const IDEMPOTENCY_RECEIPTS_COLLECTION = "idempotency_receipts";
export const RECEIPT_VERSION = 1;
export const RECEIPT_HEADER = "Idempotency-Receipt";
export const REPLAYED_HEADER = "Idempotency-Replayed";

export const RECEIPT_STATUS = Object.freeze({
  COMPLETED: "completed",
  FAILED: "failed",
  OUTCOME_UNKNOWN: "outcome_unknown",
  SUPERSEDED: "superseded",
});

const DEFAULT_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Registry of mutations that must carry an idempotency receipt. `permission`
 * is checked with `hasPermission`; `provider` feeds failure classification.
 * Additive: register a new entry here to protect another mutation.
 */
export const HIGH_RISK_MUTATIONS = Object.freeze({
  "refund.approve": Object.freeze({ permission: "admin:access", provider: "horizon" }),
  "refund.retry": Object.freeze({ permission: "admin:access", provider: "horizon" }),
  "payout.reconcile": Object.freeze({ permission: "admin:access", provider: "horizon" }),
  "creator.payout.request": Object.freeze({ permission: "creator:payouts:manage", provider: "horizon" }),
  "ownership.transfer": Object.freeze({ permission: "creator:manage", provider: null }),
});

function receiptsCollection(db) {
  return db.collection(IDEMPOTENCY_RECEIPTS_COLLECTION);
}

export function resolveReceiptSecret(secret) {
  const resolved = secret || process.env.IDEMPOTENCY_RECEIPT_SECRET || process.env.JWT_SECRET || null;
  if (!resolved) {
    // Fail closed: an unsigned receipt is worse than no receipt.
    throw new AppError("INTERNAL", { message: "IDEMPOTENCY_RECEIPT_SECRET (or JWT_SECRET) must be configured to issue idempotency receipts." });
  }
  return resolved;
}

export function actorIdOf(actor) {
  const id = actor?.id ?? actor?.sub ?? actor?.walletAddress ?? actor?.userId ?? null;
  return id === null || id === undefined || id === "" ? null : String(id);
}

/** Storage key: private to (operation, actor). Raw keys are never the _id. */
export function scopedReceiptKey(operation, actorId, key) {
  return crypto.createHash("sha256").update(`${operation}\u0000${actorId}\u0000${key}`).digest("hex");
}

/** JSON round-trip so stored, hashed and replayed responses are identical to what was sent. */
function toPlainJson(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function signingFields(receipt) {
  return {
    v: receipt.version,
    receiptId: receipt.receiptId,
    operation: receipt.operation,
    actorId: receipt.actorId,
    idempotencyKey: receipt.idempotencyKey,
    payloadHash: receipt.payloadHash,
    status: receipt.status,
    responseHash: receipt.responseHash ?? null,
    issuedAt: new Date(receipt.issuedAt).toISOString(),
    expiresAt: new Date(receipt.expiresAt).toISOString(),
  };
}

export function signReceipt(receipt, secret) {
  return crypto.createHmac("sha256", resolveReceiptSecret(secret)).update(JSON.stringify(signingFields(receipt))).digest("hex");
}

/**
 * Verifies a receipt's signature (constant-time) and expiry.
 * @returns {{ valid: boolean, reason: string | null }}
 */
export function verifyReceipt(receipt, { secret, now = new Date() } = {}) {
  if (!receipt || typeof receipt.signature !== "string") return { valid: false, reason: "missing_signature" };
  let expected;
  try {
    expected = Buffer.from(signReceipt(receipt, secret), "hex");
  } catch (error) {
    if (error?.name === "AppError") throw error;
    return { valid: false, reason: "malformed" };
  }
  const supplied = Buffer.from(receipt.signature, "hex");
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return { valid: false, reason: "signature_mismatch" };
  }
  if (new Date(receipt.expiresAt) < now) return { valid: false, reason: "expired" };
  return { valid: true, reason: null };
}

/** The client-facing projection: no stored response body, no failure internals. */
export function toPublicReceipt(receipt) {
  if (!receipt) return null;
  return {
    receiptId: receipt.receiptId,
    version: receipt.version,
    operation: receipt.operation,
    idempotencyKey: receipt.idempotencyKey,
    status: receipt.status,
    payloadHash: receipt.payloadHash,
    responseHash: receipt.responseHash ?? null,
    issuedAt: new Date(receipt.issuedAt).toISOString(),
    expiresAt: new Date(receipt.expiresAt).toISOString(),
    signature: receipt.signature,
  };
}

function getMutation(operation) {
  const mutation = Object.hasOwn(HIGH_RISK_MUTATIONS, operation) ? HIGH_RISK_MUTATIONS[operation] : null;
  if (!mutation) throw new TypeError(`Unknown high-risk mutation "${operation}". Register it in HIGH_RISK_MUTATIONS.`);
  return mutation;
}

async function authorizeMutation(actor, mutation, authorize) {
  if (!actorIdOf(actor)) throw new AppError("AUTH_UNAUTHENTICATED");
  const allowed = typeof authorize === "function" ? (await authorize(actor)) === true : hasPermission(actor, mutation.permission);
  if (!allowed) throw new AppError("AUTH_FORBIDDEN", { details: { permission: mutation.permission } });
}

function validateKey(key) {
  if (key === null || key === undefined || key === "") {
    throw new AppError("VALIDATION_MISSING_FIELD", { details: { field: "idempotencyKey" } });
  }
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
    throw new AppError("VALIDATION_FIELD", { details: { field: "idempotencyKey", rule: "8-128 chars of [A-Za-z0-9._:-]" } });
  }
}

function isDuplicateKeyError(error) {
  return error?.code === 11000;
}

function buildReceipt({ scopedKey, receiptId, operation, actorId, key, payloadHash, status, response, failure, issuedAt, ttlMs, secret, executions, priorResolution }) {
  const plainResponse = status === RECEIPT_STATUS.COMPLETED ? toPlainJson(response) : null;
  const receipt = {
    _id: scopedKey,
    receiptId: receiptId || `ikr_${crypto.randomUUID()}`,
    version: RECEIPT_VERSION,
    operation,
    actorId,
    idempotencyKey: key,
    payloadHash,
    status,
    response: plainResponse,
    responseHash: plainResponse === null ? null : hashPayload(plainResponse),
    failure: failure ?? null,
    executions: executions ?? 1,
    replayCount: 0,
    // Audit trail: the operator decision that released this key, if any.
    priorResolution: priorResolution ?? null,
    resolution: null,
    issuedAt,
    expiresAt: new Date(issuedAt.getTime() + ttlMs),
  };
  receipt.signature = signReceipt(receipt, secret);
  return receipt;
}

/**
 * Upserts a receipt unless a completed / outcome-unknown one already holds
 * the key (those are final until an operator resolves them). On a lost race
 * the existing receipt is returned.
 */
async function storeReceipt(collection, receipt) {
  try {
    await collection.updateOne(
      { _id: receipt._id, status: { $nin: [RECEIPT_STATUS.COMPLETED, RECEIPT_STATUS.OUTCOME_UNKNOWN] } },
      { $set: receipt },
      { upsert: true }
    );
    return receipt;
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    return (await collection.findOne({ _id: receipt._id })) || receipt;
  }
}

function failureSummary(classification) {
  return {
    category: classification.category,
    retryable: classification.retryable,
    requiresReconciliation: classification.requiresReconciliation,
    code: classification.stableCode,
  };
}

/**
 * Executes a high-risk mutation behind an idempotency receipt.
 *
 * @param {object} db
 * @param {object} params
 * @param {string} params.operation - key of HIGH_RISK_MUTATIONS
 * @param {string} params.key - client idempotency key (required)
 * @param {object} params.actor - authenticated session ({ sub|id|walletAddress, role })
 * @param {object} params.payload - the request's semantic payload (hashed)
 * @param {() => Promise<*>} params.handler - performs the mutation; its
 *   JSON-serialisable result is stored and replayed
 * @param {Function} [params.authorize] - (actor) => boolean override
 * @param {string} [params.secret] - signing secret (default env)
 * @param {number} [params.ttlMs] - receipt retention (default 7d)
 * @param {number} [params.lockMs] - in-flight claim lifetime, see withIdempotency
 * @param {() => Date} [params.clock]
 * @returns {Promise<{ result: *, replayed: boolean, receipt: object }>}
 * @throws {AppError} AUTH_UNAUTHENTICATED | AUTH_FORBIDDEN | VALIDATION_* |
 *   CONFLICT_IDEMPOTENCY_KEY | CONFLICT_IN_PROGRESS | UPSTREAM_OUTCOME_UNKNOWN;
 *   or the handler's own error, with `error.idempotencyReceipt` attached.
 */
export async function withIdempotencyReceipt(db, {
  operation,
  key,
  actor,
  payload,
  handler,
  authorize = null,
  secret = undefined,
  ttlMs = DEFAULT_RECEIPT_TTL_MS,
  lockMs = undefined,
  clock = () => new Date(),
} = {}) {
  const mutation = getMutation(operation);
  if (typeof handler !== "function") throw new TypeError("withIdempotencyReceipt requires a handler");

  // Authorization first: nothing about stored outcomes leaks to a caller who
  // may not perform the mutation.
  await authorizeMutation(actor, mutation, authorize);
  validateKey(key);
  const signingSecret = resolveReceiptSecret(secret);

  const actorId = actorIdOf(actor);
  const scopedKey = scopedReceiptKey(operation, actorId, key);
  const payloadHash = hashPayload(payload ?? null);
  const collection = receiptsCollection(db);

  let existing = await collection.findOne({ _id: scopedKey });
  if (existing && new Date(existing.expiresAt) < clock()) {
    await collection.deleteOne({ _id: scopedKey, receiptId: existing.receiptId });
    existing = null;
  }

  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      throw new AppError("CONFLICT_IDEMPOTENCY_KEY", { details: { idempotencyKey: key } });
    }
    if (existing.status === RECEIPT_STATUS.OUTCOME_UNKNOWN) {
      throw new AppError("UPSTREAM_OUTCOME_UNKNOWN", { details: { receiptId: existing.receiptId } });
    }
    if (existing.status === RECEIPT_STATUS.COMPLETED) {
      const verification = verifyReceipt(existing, { secret: signingSecret, now: clock() });
      if (!verification.valid) {
        // Never replay a stored outcome we cannot vouch for.
        throw new AppError("INTERNAL", { message: `Idempotency receipt failed verification (${verification.reason}).` });
      }
      await collection.updateOne({ _id: scopedKey, receiptId: existing.receiptId }, { $inc: { replayCount: 1 } });
      return { result: existing.response, replayed: true, receipt: toPublicReceipt(existing) };
    }
    // failed / superseded → fall through and execute again.
  }

  const executions = (existing?.executions ?? 0) + 1;
  const receiptBase = {
    scopedKey, operation, actorId, key, payloadHash, ttlMs, secret: signingSecret, executions,
    priorResolution: existing?.resolution ?? existing?.priorResolution ?? null,
  };

  // The failure receipt is written *inside* the claimed handler, while the
  // underlying idempotency record is still `in_progress`. That closes the
  // window in which a concurrent retry could observe the key as `failed`
  // and re-run an outcome-unknown mutation.
  const guardedHandler = async () => {
    try {
      return toPlainJson(await handler());
    } catch (error) {
      const classification = classifyThirdPartyFailure(error, { provider: mutation.provider, operation, idempotent: false });
      const status = classification.requiresReconciliation ? RECEIPT_STATUS.OUTCOME_UNKNOWN : RECEIPT_STATUS.FAILED;
      try {
        const stored = await storeReceipt(collection, buildReceipt({ ...receiptBase, status, failure: failureSummary(classification), issuedAt: clock() }));
        error.idempotencyReceipt = toPublicReceipt(stored);
      } catch {
        // Bookkeeping must not mask the handler's error. Residual risk (see
        // docs): an outcome-unknown mutation whose receipt write also failed
        // falls back to plain withIdempotency "failed → retry" semantics.
      }
      error.retryClassification = classification;
      throw error;
    }
  };

  const { result } = await withIdempotency(db, `receipt:${scopedKey}`, payload ?? null, guardedHandler, {
    ...(lockMs !== undefined ? { lockMs } : {}),
    clock,
  });

  // Also reached when withIdempotency *replays* (a previous run completed but
  // crashed before its receipt was written) — the receipt is issued now.
  const stored = await storeReceipt(collection, buildReceipt({ ...receiptBase, status: RECEIPT_STATUS.COMPLETED, response: result, issuedAt: clock() }));
  if (stored.status === RECEIPT_STATUS.COMPLETED) {
    return { result: stored.response ?? result, replayed: false, receipt: toPublicReceipt(stored) };
  }
  // A concurrent operator resolution won the race; report what is stored.
  throw new AppError("CONFLICT_STATE", { details: { receiptId: stored.receiptId, status: stored.status } });
}

/**
 * Reads a receipt by id. Visible to its owner and to `operations:read`
 * holders; everyone else gets NOT_FOUND (no existence oracle).
 */
export async function getIdempotencyReceipt(db, { receiptId, actor, secret = undefined, clock = () => new Date() } = {}) {
  const actorId = actorIdOf(actor);
  if (!actorId) throw new AppError("AUTH_UNAUTHENTICATED");
  if (typeof receiptId !== "string" || !receiptId.startsWith("ikr_")) throw new AppError("NOT_FOUND");

  const receipt = await receiptsCollection(db).findOne({ receiptId });
  if (!receipt) throw new AppError("NOT_FOUND");
  if (receipt.actorId !== actorId && !hasPermission(actor, "operations:read")) throw new AppError("NOT_FOUND");

  const verification = verifyReceipt(receipt, { secret, now: clock() });
  return { receipt: toPublicReceipt(receipt), verified: verification.valid, verificationReason: verification.reason };
}

/**
 * Operator recovery for an `outcome_unknown` receipt, after reconciling with
 * the provider (e.g. looking up the Stellar transaction hash).
 *
 *   outcome "not_applied" → receipt becomes `superseded`; the owner's next
 *                           retry with the same key executes again.
 *   outcome "applied"     → receipt becomes `completed` with the operator-
 *                           supplied `response`; retries replay it and the
 *                           mutation never executes again.
 *
 * Authorization and evidence rules are those of authorizeAmbiguousRetry
 * (operations:retry_override + evidenceRef). The transition is conditional
 * on the receipt still being `outcome_unknown`, so two operators cannot both
 * resolve it.
 */
export async function resolveOutcomeUnknownReceipt(db, {
  receiptId,
  actor,
  reconciliation,
  response = undefined,
  authorize = null,
  secret = undefined,
  clock = () => new Date(),
} = {}) {
  const collection = receiptsCollection(db);
  const receipt = typeof receiptId === "string" ? await collection.findOne({ receiptId }) : null;

  // Authorize before revealing whether the receipt exists.
  const decision = await authorizeAmbiguousRetry({
    actor,
    authorize,
    reconciliation,
    clock,
    classification: { requiresReconciliation: receipt ? receipt.status === RECEIPT_STATUS.OUTCOME_UNKNOWN : true },
  });
  if (!receipt) throw new AppError("NOT_FOUND");

  const signingSecret = resolveReceiptSecret(secret);
  const resolution = {
    outcome: decision.outcome,
    evidenceRef: decision.evidenceRef,
    resolvedBy: decision.actorId,
    resolvedAt: decision.decidedAt,
  };

  let next;
  if (decision.outcome === RECONCILIATION_OUTCOMES.APPLIED) {
    if (response === undefined) throw new AppError("VALIDATION_MISSING_FIELD", { details: { field: "response" } });
    const plain = toPlainJson(response);
    next = { ...receipt, status: RECEIPT_STATUS.COMPLETED, response: plain, responseHash: hashPayload(plain), resolution };
  } else {
    next = { ...receipt, status: RECEIPT_STATUS.SUPERSEDED, response: null, responseHash: null, resolution };
  }
  next.signature = signReceipt(next, signingSecret);

  const { _id, ...fields } = next;
  const update = await collection.updateOne({ _id, status: RECEIPT_STATUS.OUTCOME_UNKNOWN }, { $set: fields });
  if (!update?.matchedCount) {
    throw new AppError("CONFLICT_STATE", { message: "Receipt was resolved concurrently." });
  }
  return { receipt: toPublicReceipt(next), decision };
}
