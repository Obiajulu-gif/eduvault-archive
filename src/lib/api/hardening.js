import { auditLog } from "./audit";
import { slidingWindowRateLimit } from "./rateLimit";
import { withSensitiveRateLimit } from "./sensitiveRateLimit.js";
import { clientKey } from "./clientKey.mjs";
import { downloadBurstController, extractClientIp } from "@/lib/downloads/downloadBurstTelemetry";
import { ValidationError } from "./validation";
import { captureException } from "@/lib/sentry";
import { AppError, isAppError } from "@/lib/errors/AppError.js";
import { renderErrorResponse } from "@/lib/errors/renderErrorResponse.js";

export { clientKey } from "./clientKey.mjs";

export async function withApiErrorHandling(request, options, handler) {
  const route = options.route;
  const method = request.method || "GET";
  try {
    return await handler();
  } catch (error) {
    if (error instanceof ValidationError) {
      auditLog({ event: "validation_failed", route, method, status: 400 });
      return renderErrorResponse(new AppError("VALIDATION_FIELD"), { request });
    }

    captureException(error, { route, method });
    return renderErrorResponse(
      isAppError(error)
        ? error
        : new AppError(options.errorCode || "INTERNAL", { cause: error }),
      { request }
    );
  }
}

export async function withApiHardening(request, options, handler) {
  const route = options.route;
  const method = request.method || "GET";
  if (options.tieredRateLimit) {
    const tieredConfig =
      typeof options.tieredRateLimit === "string"
        ? { route, policy: options.tieredRateLimit }
        : { route, ...options.tieredRateLimit };
    return withSensitiveRateLimit(request, tieredConfig, () =>
      withApiErrorHandling(request, options, handler)
    );
  }
  const rateLimit = await slidingWindowRateLimit(`${route}:${method}:${clientKey(request)}`, options.rateLimit);

  if (!rateLimit.allowed) {
    auditLog({ event: "rate_limit_blocked", route, method, status: 429 });

    // Download routes additionally report the block to the burst telemetry
    // layer (#1214): a plain 429 here used to be a single audit line with no
    // subject, no repeat count and nothing an operator could alert on.
    if (options.burstScope === "download") {
      try {
        downloadBurstController.recordRateLimitBlock({
          actor: clientKey(request),
          ip: extractClientIp(request.headers),
          route,
          method,
        });
      } catch (err) {
        console.error("[hardening] download burst telemetry failed:", err);
      }
    }

    return renderErrorResponse(new AppError("RATE_LIMITED"), {
      request,
      retryAfter: rateLimit.retryAfter,
    });
  }

  return withApiErrorHandling(request, options, handler);
}
