import assert from "node:assert/strict";
import { test } from "node:test";

import { checkRateLimit, resetRateLimits, getRateLimitTelemetry, resetRateLimitTelemetry } from "../../src/lib/api/rateLimit.js";

test("checkRateLimit blocks after the configured request limit", () => {
  resetRateLimits();
  resetRateLimitTelemetry();

  assert.equal(checkRateLimit("profile:local", { limit: 2, now: 1000 }).allowed, true);
  assert.equal(checkRateLimit("profile:local", { limit: 2, now: 1001 }).allowed, true);

  const blocked = checkRateLimit("profile:local", { limit: 2, now: 1002 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfter, 60);
  assert.equal(getRateLimitTelemetry("profile:local").blocked, 1);
});
