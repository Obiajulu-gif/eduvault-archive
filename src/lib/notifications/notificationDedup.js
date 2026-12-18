/** Deterministic dedupe key helpers for notification producers. */
export function notificationDedupeKey(parts) {
  return parts.filter((p) => p !== undefined && p !== null && p !== '').map(String).join(':');
}

// ─── #1252 Deduplication store and delivery receipts ────────────────────────

import crypto from "node:crypto";
export const NOTIFICATION_DEDUP_COLLECTION = "notification_dedup";
export const NOTIFICATION_RECEIPT_COLLECTION = "notification_receipts";

/**
 * Idempotent-send gate: returns { delivered: false, existing } when a
 * notification with the same dedupeKey was already sent, so callers never
 * re-deliver the same event to the same recipient.
 * Returns { delivered: true } when the slot is successfully claimed.
 */
export async function claimNotificationSlot(db, { dedupeKey, recipientId, channel, now = new Date() } = {}) {
  if (!dedupeKey || !recipientId) throw new Error("dedupeKey and recipientId are required");
  const col = db.collection(NOTIFICATION_DEDUP_COLLECTION);
  const existing = await col.findOne({ _id: dedupeKey, recipientId });
  if (existing) return { delivered: false, existing };
  try {
    await col.insertOne({ _id: dedupeKey, recipientId, channel: channel ?? "email", claimedAt: now });
  } catch (e) {
    if (e?.code === 11000) {
      return { delivered: false, existing: await col.findOne({ _id: dedupeKey, recipientId }) };
    }
    throw e;
  }
  return { delivered: true };
}

/**
 * Record a delivery receipt once the notification has been accepted by the
 * downstream transport (e.g. SMTP 2xx, webhook 2xx).  Idempotent.
 */
export async function recordDeliveryReceipt(db, { dedupeKey, recipientId, channel, messageId, now = new Date() } = {}) {
  const id = crypto.createHash("sha256").update(`${dedupeKey}:${recipientId}`).digest("hex");
  const col = db.collection(NOTIFICATION_RECEIPT_COLLECTION);
  const existing = await col.findOne({ _id: id });
  if (existing) return { receipt: existing, replayed: true };
  const receipt = { _id: id, dedupeKey, recipientId, channel: channel ?? "email", messageId: messageId ?? null, deliveredAt: now };
  try { await col.insertOne(receipt); }
  catch (e) { if (e?.code === 11000) return { receipt: await col.findOne({ _id: id }), replayed: true }; throw e; }
  return { receipt, replayed: false };
}
