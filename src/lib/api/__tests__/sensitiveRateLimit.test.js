import nodeCrypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({
  NextResponse: {
    next: () => new Response(null, { status: 200 }),
    json: (body, init) =>
      new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { "content-type": "application/json", ...(init?.headers || {}) },
      }),
    redirect: (url) => new Response(null, { status: 307, headers: { location: String(url) } }),
  },
}));

import { withApiHardening } from "../hardening";
import { resetSensitiveRateLimitState } from "../sensitiveRateLimit";
import { applyRateLimiting } from "@/proxy";

const SECRET = "vitest-rate-limit-secret";

function signJwt(payload, secret = SECRET) {
  const b64 = (s) =>
    Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = b64(JSON.stringify(payload));
  const sig = nodeCrypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `${h}.${p}.${sig}`;
}

function makeProxyReq(pathname, { method = "POST", ip = "198.51.100.50", token = null } = {}) {
  const headers = new Headers({ "x-vercel-forwarded-for": ip });
  if (token) headers.set("cookie", `auth_token=${token}`);
  return {
    method,
    url: `http://localhost${pathname}`,
    nextUrl: { pathname },
    headers,
    cookies: { get: (k) => (k === "auth_token" && token ? { value: token } : undefined) },
  };
}

describe("Proxy & withApiHardening tiered rate limiting (#80)", () => {
  beforeEach(() => {
    resetSensitiveRateLimitState();
  });

  it("blocks anonymous upload bursts at 5/hr in proxy while allowing authenticated creators up to 60/hr", async () => {
    for (let i = 0; i < 5; i += 1) {
      const ok = await applyRateLimiting(makeProxyReq("/api/materials/upload"), { jwtSecret: SECRET });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("X-RateLimit-Tier")).toBe("anonymous");
    }
    const blocked = await applyRateLimiting(makeProxyReq("/api/materials/upload"), { jwtSecret: SECRET });
    expect(blocked.status).toBe(429);

    const creatorToken = signJwt({ sub: "creator_99", role: "creator" });
    for (let i = 0; i < 8; i += 1) {
      const okCreator = await applyRateLimiting(
        makeProxyReq("/api/materials/upload", { token: creatorToken }),
        { jwtSecret: SECRET }
      );
      expect(okCreator.status).toBe(200);
      expect(okCreator.headers.get("X-RateLimit-Tier")).toBe("creator");
      expect(okCreator.headers.get("X-RateLimit-Limit")).toBe("60");
    }
  });

  it("enforces tieredRateLimit inside withApiHardening on registration routes", async () => {
    const req = () =>
      new Request("http://localhost/api/profile", {
        method: "POST",
        headers: { "x-vercel-forwarded-for": "203.0.113.88" },
      });
    const res1 = await withApiHardening(
      req(),
      { route: "profile", tieredRateLimit: { policy: "registration", limits: { anonymous: 1, creator: 10 } } },
      async () => new Response(JSON.stringify({ ok: true }), { status: 201 })
    );
    expect(res1.status).toBe(201);
    const res2 = await withApiHardening(
      req(),
      { route: "profile", tieredRateLimit: { policy: "registration", limits: { anonymous: 1, creator: 10 } } },
      async () => new Response("unexpected", { status: 201 })
    );
    expect(res2.status).toBe(429);
  });
});
