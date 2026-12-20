import { createHmac, timingSafeEqual } from "node:crypto";

export function verifySignedWebhookWithReplayProtection({
  payload,
  timestampSec,
  signatureHex,
  secret,
  nowSec,
  seenSignatures,
  maxSkewSec = 300,
}) {
  if (Math.abs(nowSec - timestampSec) > maxSkewSec) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }
  if (seenSignatures.has(signatureHex)) {
    return { ok: false, reason: "replay_detected" };
  }
  const expected = createHmac("sha256", secret)
    .update(`${timestampSec}.${payload}`)
    .digest("hex");
  const actualBuf = Buffer.from(signatureHex, "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: "invalid_signature" };
  }
  seenSignatures.add(signatureHex);
  return { ok: true };
}

export class OverlappingKeyRing {
  constructor(keys) {
    this.keys = [...keys];
  }

  verifyWithAnyActiveKey(checkFn, nowMs) {
    const active = this.keys.filter((k) => nowMs >= k.validFromMs && nowMs <= k.validUntilMs);
    for (const key of active) {
      if (checkFn(key.secret)) return { ok: true, keyId: key.keyId };
    }
    return { ok: false, keyId: null };
  }
}

export function evaluateEndpointAuthorizationMatrix(cases) {
  return cases.map((c) => {
    const allowed = c.allowedRoles.includes(c.role);
    return {
      endpoint: c.endpoint,
      role: c.role,
      expectedStatus: allowed ? 200 : 403,
      passed: (allowed ? 200 : 403) === c.expectedStatus,
    };
  });
}

export function paginateCursorWithConcurrentInserts(rows, { afterKey = null, limit = 10 } = {}) {
  const ordered = [...rows].sort((a, b) =>
    a.createdAtMs !== b.createdAtMs
      ? a.createdAtMs - b.createdAtMs
      : a.id.localeCompare(b.id),
  );
  const startIdx = afterKey
    ? ordered.findIndex((r) => `${r.createdAtMs}:${r.id}` > afterKey)
    : 0;
  const slice = startIdx === -1 ? [] : ordered.slice(startIdx, startIdx + limit);
  const last = slice.at(-1);
  return {
    items: slice,
    nextCursor: last ? `${last.createdAtMs}:${last.id}` : null,
  };
}
