import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  OverlappingKeyRing,
  evaluateEndpointAuthorizationMatrix,
  paginateCursorWithConcurrentInserts,
  verifySignedWebhookWithReplayProtection,
} from "../src/lib/security/webhooksAndPagination.mjs";

test("webhook signature verifies timestamp window and rejects replays (#1297)", () => {
  const seen = new Set();
  const sig = createHmac("sha256", "sec").update("1000.hello").digest("hex");
  const ok = verifySignedWebhookWithReplayProtection({
    payload: "hello",
    timestampSec: 1000,
    signatureHex: sig,
    secret: "sec",
    nowSec: 1020,
    seenSignatures: seen,
  });
  assert.equal(ok.ok, true);
  const replay = verifySignedWebhookWithReplayProtection({
    payload: "hello",
    timestampSec: 1000,
    signatureHex: sig,
    secret: "sec",
    nowSec: 1025,
    seenSignatures: seen,
  });
  assert.equal(replay.reason, "replay_detected");
});

test("overlapping key ring verifies with either active key during rotation (#1294)", () => {
  const ring = new OverlappingKeyRing([
    { keyId: "k1", secret: "old", validFromMs: 0, validUntilMs: 200 },
    { keyId: "k2", secret: "new", validFromMs: 100, validUntilMs: 300 },
  ]);
  assert.equal(ring.verifyWithAnyActiveKey((s) => s === "old", 150).keyId, "k1");
  assert.equal(ring.verifyWithAnyActiveKey((s) => s === "new", 150).keyId, "k2");
  assert.equal(ring.verifyWithAnyActiveKey((s) => s === "old", 250).ok, false);
});

test("authorization matrix enforces role boundaries (#1285)", () => {
  const results = evaluateEndpointAuthorizationMatrix([
    { endpoint: "/api/admin/rotate", role: "admin", allowedRoles: ["admin"], expectedStatus: 200 },
    { endpoint: "/api/admin/rotate", role: "student", allowedRoles: ["admin"], expectedStatus: 403 },
  ]);
  assert.equal(results.every((r) => r.passed), true);
});

test("cursor pagination stays stable across concurrent inserts (#1287)", () => {
  const rows = [
    { id: "a", createdAtMs: 10 },
    { id: "b", createdAtMs: 10 },
    { id: "c", createdAtMs: 20 },
  ];
  const p1 = paginateCursorWithConcurrentInserts(rows, { limit: 2 });
  assert.deepEqual(p1.items.map((r) => r.id), ["a", "b"]);
  rows.push({ id: "d", createdAtMs: 15 });
  const p2 = paginateCursorWithConcurrentInserts(rows, { afterKey: p1.nextCursor, limit: 2 });
  assert.deepEqual(p2.items.map((r) => r.id), ["d", "c"]);
});
