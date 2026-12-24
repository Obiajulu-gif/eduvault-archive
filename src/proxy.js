/**
 * Route protection proxy — Next.js 16+ convention.
 *
 * Enforces tiered rate limiting + abuse monitoring on sensitive API routes
 * (uploads, registration/profile onboarding, auth, marketplace) and JWT
 * protection on dashboard routes.
 */
import { NextResponse } from "next/server";
import { isProtectedDashboardPath, verifyDashboardToken } from "@/lib/auth/session";
import {
  buildRateLimitExceededResponse,
  buildRateLimitHeaders,
  evaluateSensitiveRateLimit,
} from "@/lib/api/sensitiveRateLimit";
import { logger } from "@/lib/logger";

export const PROXY_RATE_LIMIT_RULES = [
  {
    pattern: /^\/api\/(upload|materials\/upload|materials\/bulk-upload|creator\/materials)(\/|$)/,
    policy: "upload",
    label: "proxy:upload",
  },
  {
    pattern: /^\/api\/(profile|creator\/profile)(\/|$)/,
    methods: new Set(["POST", "PUT", "PATCH", "DELETE"]),
    policy: "registration",
    label: "proxy:registration",
  },
  {
    pattern: /^\/api\/auth\//,
    policy: "auth",
    label: "proxy:auth",
  },
  {
    pattern: /^\/api\/(market-materials|subjects)(\/|$)/,
    policy: "marketplace",
    label: "proxy:marketplace",
  },
];

export async function applyRateLimiting(request, options = {}) {
  const { pathname } = request.nextUrl;
  const method = (request.method || "GET").toUpperCase();

  for (const rule of PROXY_RATE_LIMIT_RULES) {
    if (!rule.pattern.test(pathname)) continue;
    if (rule.methods && !rule.methods.has(method)) continue;

    const decision = await evaluateSensitiveRateLimit(request, {
      ...options,
      route: rule.label,
      policy: rule.policy,
    });
    if (!decision.allowed) {
      return buildRateLimitExceededResponse(decision, pathname);
    }

    const response = NextResponse.next();
    for (const [k, v] of Object.entries(buildRateLimitHeaders(decision))) {
      response.headers.set(k, v);
    }
    return response;
  }

  return null;
}
export async function proxy(req) {
  // ── Tiered rate limiting & monitoring for sensitive API routes ──────────
  const rateLimitResponse = await applyRateLimiting(req);
  if (rateLimitResponse) return rateLimitResponse;

  // ── Dashboard auth protection ───────────────────────────────────────────
  const token = req.cookies.get("auth_token")?.value;
  const { pathname } = req.nextUrl;

  logger.info(
    {
      method: req.method,
      url: req.url,
      pathname,
      timestamp: new Date().toISOString(),
    },
    "Incoming request"
  );

  if (!isProtectedDashboardPath(pathname)) {
    return NextResponse.next();
  }

  const secret = process.env.JWT_SECRET;
  if (!token || !secret) {
    const url = new URL("/", req.url);
    return NextResponse.redirect(url);
  }

  const verification = await verifyDashboardToken(token, secret);
  if (!verification.valid) {
    const url = new URL("/", req.url);
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/dashboard/:path*", "/api/:path*"],
};
