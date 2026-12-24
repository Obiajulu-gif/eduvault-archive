/**
 * Tiered rate-limiting middleware and abuse monitoring for sensitive API routes
 * (Issue #80: protect file uploads, registration/profile onboarding, and auth).
 *
 * Differentiates caller tiers:
 *   - "creator": authenticated creator or admin session (higher rate limits)
 *   - "authenticated": valid signed-in user session without creator role
 *   - "anonymous": unauthenticated browser / guest caller (strictest limits)
 */
import { verifyDashboardToken } from "../auth/session.js";
import { logger } from "../logger.js";
import { auditLog } from "./audit.js";
import { clientKey } from "./clientKey.mjs";
import * as rateLimitMod from "./rateLimit.js";

export const RATE_LIMIT_TIERS = Object.freeze({
  ANONYMOUS: "anonymous",
  AUTHENTICATED: "authenticated",
  CREATOR: "creator",
});

/**
 * Default tiered policies for sensitive API surfaces.
 * Creators receive substantially higher budgets than anonymous browsers.
 */
export const SENSITIVE_ROUTE_POLICIES = Object.freeze({
  upload: {
    label: "upload",
    windowMs: 60 * 60_000, // 1 hour
    limits: { anonymous: 5, authenticated: 15, creator: 60 },
  },
  uploadBurst: {
    label: "upload-burst",
    windowMs: 60_000, // 1 minute
    limits: { anonymous: 3, authenticated: 10, creator: 30 },
  },
  registration: {
    label: "registration",
    windowMs: 60_000, // 1 minute
    limits: { anonymous: 5, authenticated: 20, creator: 40 },
  },
  auth: {
    label: "auth",
    windowMs: 60_000, // 1 minute
    limits: { anonymous: 20, authenticated: 40, creator: 60 },
  },
  marketplace: {
    label: "marketplace",
    windowMs: 60_000, // 1 minute
    limits: { anonymous: 100, authenticated: 200, creator: 300 },
  },
});

const monitoringEvents = [];
const MAX_MONITORING_EVENTS = 250;
function extractCookieToken(request) {
  const cookieStoreValue = request?.cookies?.get?.("auth_token")?.value;
  if (cookieStoreValue) return cookieStoreValue;

  const cookieHeader = request?.headers?.get?.("cookie") || "";
  const match = cookieHeader.match(/(?:^|;\s*)auth_token=([^;]+)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function classifyPayloadTier(payload) {
  if (!payload || typeof payload !== "object") {
    return RATE_LIMIT_TIERS.ANONYMOUS;
  }
  const role = String(payload.role || "").toLowerCase();
  const permissions = Array.isArray(payload.permissions) ? payload.permissions : [];
  if (
    role === "creator" ||
    role === "admin" ||
    role === "service" ||
    payload.isCreator === true ||
    permissions.includes("creator:manage")
  ) {
    return RATE_LIMIT_TIERS.CREATOR;
  }
  return RATE_LIMIT_TIERS.AUTHENTICATED;
}

/**
 * Resolve the caller's rate-limit tier and stable bucket identity from a
 * Next.js / Fetch Request without trusting unverified client headers for tier
 * elevation.
 */
export async function resolveRateLimitActor(request, options = {}) {
  const ipKey = clientKey(request);
  if (typeof options.resolveActor === "function") {
    const custom = await options.resolveActor(request);
    if (custom && custom.tier) {
      return {
        tier: custom.tier,
        actorId: custom.actorId || ipKey,
        ipKey,
      };
    }
  }

  const token = extractCookieToken(request);
  const secret = options.jwtSecret ?? process.env.JWT_SECRET;
  if (token && secret) {
    const verifier = options.verifyToken || verifyDashboardToken;
    const verified = await verifier(token, secret);
    if (verified?.valid && verified.payload) {
      const tier = classifyPayloadTier(verified.payload);
      const subject =
        verified.payload.sub ||
        verified.payload.walletAddress ||
        verified.payload.address ||
        ipKey;
      return {
        tier,
        actorId: `${tier}:${String(subject)}`,
        ipKey,
      };
    }
  }

  return {
    tier: RATE_LIMIT_TIERS.ANONYMOUS,
    actorId: `anon-ip:${ipKey}`,
    ipKey,
  };
}
function selectTierLimit(policy, tier) {
  if (typeof policy?.limit === "number") {
    return policy.limit;
  }
  const limits = policy?.limits || {};
  if (tier === RATE_LIMIT_TIERS.CREATOR && typeof limits.creator === "number") {
    return limits.creator;
  }
  if (
    tier === RATE_LIMIT_TIERS.AUTHENTICATED &&
    typeof limits.authenticated === "number"
  ) {
    return limits.authenticated;
  }
  if (typeof limits.anonymous === "number") {
    return limits.anonymous;
  }
  return 60;
}

export function buildRateLimitHeaders(decision) {
  const headers = {
    "X-RateLimit-Limit": String(decision.limit),
    "X-RateLimit-Remaining": String(decision.remaining),
    "X-RateLimit-Reset": String(decision.resetAt),
    "X-RateLimit-Tier": String(decision.tier),
  };
  if (!decision.allowed) {
    headers["Retry-After"] = String(decision.retryAfter);
  }
  return headers;
}

function recordMonitoringHit(entry) {
  monitoringEvents.push(entry);
  if (monitoringEvents.length > MAX_MONITORING_EVENTS) {
    monitoringEvents.shift();
  }
  const logPayload = {
    event: entry.potentialAttack
      ? "rate_limit_attack_suspected"
      : "rate_limit_hit",
    route: entry.route,
    method: entry.method,
    tier: entry.tier,
    bucketKey: entry.bucketKey,
    limit: entry.limit,
    windowMs: entry.windowMs,
    blockedCount: entry.blockedCount,
    abuseThreshold: entry.abuseThreshold,
    potentialAttack: entry.potentialAttack,
    retryAfter: entry.retryAfter,
    status: 429,
  };

  auditLog(logPayload);
  if (entry.potentialAttack) {
    logger.error(logPayload, "Potential rate-limit abuse attack detected");
  } else {
    logger.warn(logPayload, "Sensitive API route rate-limit threshold exceeded");
  }
}

export function getRateLimitMonitoringEvents() {
  return [...monitoringEvents];
}

export function resetSensitiveRateLimitState() {
  monitoringEvents.length = 0;
  rateLimitMod.resetRateLimits?.();
  rateLimitMod.resetRateLimitTelemetry?.();
}
/**
 * Evaluate a sensitive route's tiered rate limit for an incoming request.
 */
export async function evaluateSensitiveRateLimit(request, options = {}) {
  const policy =
    typeof options.policy === "string"
      ? SENSITIVE_ROUTE_POLICIES[options.policy]
      : options.policy || SENSITIVE_ROUTE_POLICIES.auth;
  const route =
    options.route ||
    policy?.label ||
    request?.nextUrl?.pathname ||
    new URL(request?.url || "http://localhost/api").pathname;
  const method = (request?.method || "GET").toUpperCase();
  const windowMs = options.windowMs ?? policy?.windowMs ?? 60_000;
  const now = options.now ?? Date.now();

  const actor = await resolveRateLimitActor(request, options);
  const limit = selectTierLimit(options.limits ? { limits: options.limits } : policy, actor.tier);
  const bucketKey = `${route}:${method}:${actor.actorId}`;

  const result = await rateLimitMod.slidingWindowRateLimit(bucketKey, {
    limit,
    windowMs,
    now,
    redisClient: options.redisClient ?? null,
  });

  const telemetry = rateLimitMod.getRateLimitTelemetry?.(bucketKey) ?? {
    blocked: result.allowed ? 0 : 1,
    abuseThreshold: Number(process.env.RATE_LIMIT_ABUSE_THRESHOLD || 10),
    abusive: false,
  };
  const decision = {
    ...result,
    limit,
    windowMs,
    tier: actor.tier,
    actorId: actor.actorId,
    bucketKey,
    route,
    method,
    blockedCount: telemetry.blocked,
    abuseThreshold: telemetry.abuseThreshold,
    potentialAttack: !result.allowed && telemetry.abusive,
  };

  if (!result.allowed) {
    recordMonitoringHit({
      ...decision,
      timestamp: new Date(now).toISOString(),
    });
  }

  return decision;
}

export function buildRateLimitExceededResponse(decision, instancePath) {
  const headers = buildRateLimitHeaders(decision);
  return new Response(
    JSON.stringify({
      type: "about:blank",
      title: "Too Many Requests",
      status: 429,
      code: "RATE_LIMITED",
      retryable: true,
      retryAfter: decision.retryAfter,
      tier: decision.tier,
      detail: `Rate limit exceeded. Please retry after ${decision.retryAfter} seconds.`,
      instance: instancePath || decision.route,
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/problem+json",
        ...headers,
      },
    }
  );
}

/**
 * Reusable Next.js App Router wrapper applying tiered rate limiting, standard
 * X-RateLimit-* headers, and structured attack monitoring logs.
 */
export async function withSensitiveRateLimit(request, options, handler) {
  const decision = await evaluateSensitiveRateLimit(request, options);
  if (!decision.allowed) {
    const pathname =
      request?.nextUrl?.pathname ||
      new URL(request?.url || "http://localhost/api").pathname;
    return buildRateLimitExceededResponse(decision, pathname);
  }
  const response = await handler(decision);
  if (response?.headers?.set) {
    const headers = buildRateLimitHeaders(decision);
    for (const [key, val] of Object.entries(headers)) {
      if (!response.headers.has(key)) response.headers.set(key, val);
    }
  }
  return response;
}
