import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { describe, test, beforeEach } from "node:test";

import {
  RATE_LIMIT_TIERS,
  SENSITIVE_ROUTE_POLICIES,
  evaluateSensitiveRateLimit,
  getRateLimitMonitoringEvents,
  resetSensitiveRateLimitState,
  resolveRateLimitActor,
  withSensitiveRateLimit,
} from "../../src/lib/api/sensitiveRateLimit.js";

const TEST_SECRET = "unit-test-jwt-secret-for-rate-limiting";

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function signTestJwt(payload, secret = TEST_SECRET) {
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = nodeCrypto
    .createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return `${header}.${body}.${sig}`;
}

function makeRequest(url, { method = "POST", ip = "198.51.100.10", token = null } = {}) {
  const headers = new Headers({
    "x-vercel-forwarded-for": ip,
    "user-agent": "EduVaultTest/1.0",
  });
  if (token) {
    headers.set("cookie", `auth_token=${encodeURIComponent(token)}`);
  }
  return new Request(url, { method, headers });
}

describe("Sensitive API route tiered rate limiting & monitoring (#80)", () => {
  beforeEach(() => {
    resetSensitiveRateLimitState();
  });

  test("resolves anonymous, authenticated, and creator tiers and rejects forged JWTs", async () => {
    const anonReq = makeRequest("http://localhost/api/upload");
    const anon = await resolveRateLimitActor(anonReq, { jwtSecret: TEST_SECRET });
    assert.equal(anon.tier, RATE_LIMIT_TIERS.ANONYMOUS);

    const learnerJwt = signTestJwt({ sub: "user_1", role: "learner" });
    const authActor = await resolveRateLimitActor(
      makeRequest("http://localhost/api/upload", { token: learnerJwt }),
      { jwtSecret: TEST_SECRET }
    );
    assert.equal(authActor.tier, RATE_LIMIT_TIERS.AUTHENTICATED);

    const creatorJwt = signTestJwt({ sub: "creator_1", role: "creator" });
    const creatorActor = await resolveRateLimitActor(
      makeRequest("http://localhost/api/upload", { token: creatorJwt }),
      { jwtSecret: TEST_SECRET }
    );
    assert.equal(creatorActor.tier, RATE_LIMIT_TIERS.CREATOR);
    assert.equal(creatorActor.actorId, "creator:creator_1");

    const forgedJwt = signTestJwt({ sub: "creator_1", role: "creator" }, "wrong-secret");
    const forgedActor = await resolveRateLimitActor(
      makeRequest("http://localhost/api/upload", { token: forgedJwt }),
      { jwtSecret: TEST_SECRET }
    );
    assert.equal(forgedActor.tier, RATE_LIMIT_TIERS.ANONYMOUS);
  });
  test("grants higher upload and registration limits to authenticated creators than anonymous browsers", async () => {
    const anonLimits = SENSITIVE_ROUTE_POLICIES.uploadBurst.limits;
    assert.ok(anonLimits.creator > anonLimits.anonymous);

    // Anonymous caller hits 429 after 3 upload burst requests
    for (let i = 0; i < anonLimits.anonymous; i += 1) {
      const ok = await evaluateSensitiveRateLimit(
        makeRequest("http://localhost/api/upload", { ip: "198.51.100.25" }),
        { route: "upload", policy: "uploadBurst", jwtSecret: TEST_SECRET, now: 10_000 + i }
      );
      assert.equal(ok.allowed, true);
      assert.equal(ok.tier, "anonymous");
    }

    const blockedAnon = await evaluateSensitiveRateLimit(
      makeRequest("http://localhost/api/upload", { ip: "198.51.100.25" }),
      { route: "upload", policy: "uploadBurst", jwtSecret: TEST_SECRET, now: 10_100 }
    );
    assert.equal(blockedAnon.allowed, false);

    // Authenticated creator sharing the SAME IP still succeeds under higher creator budget
    const creatorJwt = signTestJwt({ sub: "creator_42", role: "creator" });
    for (let i = 0; i < anonLimits.anonymous + 5; i += 1) {
      const res = await withSensitiveRateLimit(
        makeRequest("http://localhost/api/upload", {
          ip: "198.51.100.25",
          token: creatorJwt,
        }),
        { route: "upload", policy: "uploadBurst", jwtSecret: TEST_SECRET, now: 10_200 + i },
        async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("X-RateLimit-Tier"), "creator");
      assert.equal(res.headers.get("X-RateLimit-Limit"), String(anonLimits.creator));
    }
  });

  test("returns RFC 7807 429 headers and logs monitoring alerts on repeated rate-limit hits", async () => {
    const prevThreshold = process.env.RATE_LIMIT_ABUSE_THRESHOLD;
    process.env.RATE_LIMIT_ABUSE_THRESHOLD = "2";
    try {
      const opts = {
        route: "profile",
        policy: "registration",
        limits: { anonymous: 1, authenticated: 5, creator: 10 },
        jwtSecret: TEST_SECRET,
      };
      const first = await withSensitiveRateLimit(
        makeRequest("http://localhost/api/profile", { ip: "203.0.113.77" }),
        { ...opts, now: 20_000 },
        async () => new Response("created", { status: 201 })
      );
      assert.equal(first.status, 201);

      const hit1 = await withSensitiveRateLimit(
        makeRequest("http://localhost/api/profile", { ip: "203.0.113.77" }),
        { ...opts, now: 20_010 },
        async () => new Response("unexpected", { status: 201 })
      );
      assert.equal(hit1.status, 429);
      assert.equal(hit1.headers.get("content-type"), "application/problem+json");
      assert.ok(Number(hit1.headers.get("Retry-After")) >= 1);
      assert.equal(hit1.headers.get("X-RateLimit-Remaining"), "0");

      const hit2 = await withSensitiveRateLimit(
        makeRequest("http://localhost/api/profile", { ip: "203.0.113.77" }),
        { ...opts, now: 20_020 },
        async () => new Response("unexpected", { status: 201 })
      );
      assert.equal(hit2.status, 429);

      const events = getRateLimitMonitoringEvents();
      assert.equal(events.length, 2);
      assert.equal(events[0].potentialAttack, false);
      assert.equal(events[1].potentialAttack, true);
      assert.equal(events[1].blockedCount, 2);
      assert.equal(events[1].route, "profile");
    } finally {
      if (prevThreshold === undefined) delete process.env.RATE_LIMIT_ABUSE_THRESHOLD;
      else process.env.RATE_LIMIT_ABUSE_THRESHOLD = prevThreshold;
    }
  });
});
