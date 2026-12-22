/**
 * POST /api/internal/risk-score
 *
 * Internal endpoint that runs explainable risk scoring for a high-impact action
 * before it is executed.  Callers are expected to be server-side services or
 * admin tooling — the route is protected by the service/admin token.
 *
 * Request body (JSON):
 *   {
 *     action: string,          // One of HIGH_IMPACT_ACTIONS
 *     ctx:    object,          // Enriched context for signal evaluation
 *     actorId?: string,        // For audit logging
 *   }
 *
 * Response (JSON):
 *   {
 *     action, score, level, gate, contributors, explanation,
 *     policyVersion, evaluatedAt
 *   }
 */

import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/api/auth";
import { scoreAction, HIGH_IMPACT_ACTIONS } from "@/lib/security/riskScoring";
import { auditLog } from "@/lib/api/audit";
import { getErrorCode } from "@/lib/errors/codes";
import {
  CORRELATION_HEADER,
  extractCorrelationId,
  runWithCorrelationId,
} from "@/lib/api/correlationPropagation";

const VALID_ACTIONS = new Set(Object.values(HIGH_IMPACT_ACTIONS));

export async function POST(request) {
  const correlationId = extractCorrelationId(request);
  const baseHeaders = { [CORRELATION_HEADER]: correlationId };

  return runWithCorrelationId(correlationId, async () => {
    // Require admin or service token
    const authResult = await requirePermission(request, "admin:access", { allowService: true });
    if (!authResult.ok) {
      const errCode = getErrorCode(authResult.status === 401 ? "AUTH_UNAUTHENTICATED" : "AUTH_FORBIDDEN");
      return NextResponse.json(
        { error: errCode.code, message: errCode.userMessage, correlationId },
        { status: errCode.status, headers: baseHeaders }
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      const errCode = getErrorCode("VALIDATION_FAILED");
      return NextResponse.json(
        { error: errCode.code, message: "Request body must be valid JSON.", correlationId },
        { status: errCode.status, headers: baseHeaders }
      );
    }

    const { action, ctx = {}, actorId } = body ?? {};

    if (typeof action !== "string" || !VALID_ACTIONS.has(action)) {
      return NextResponse.json(
        {
          error: "VALIDATION_FIELD",
          message: `"action" must be one of: ${[...VALID_ACTIONS].join(", ")}`,
          validActions: [...VALID_ACTIONS],
          correlationId,
        },
        { status: 400, headers: baseHeaders }
      );
    }

    if (typeof ctx !== "object" || ctx === null || Array.isArray(ctx)) {
      return NextResponse.json(
        { error: "VALIDATION_FIELD", message: '"ctx" must be a plain object.', correlationId },
        { status: 400, headers: baseHeaders }
      );
    }

    const actorRole = authResult.user?.role ?? "service";
    const result = scoreAction(action, ctx, {
      actor: { id: authResult.user?.sub ?? "service", role: actorRole },
    });

    auditLog({
      event: "risk_score_evaluated",
      actor: actorId ? String(actorId) : authResult.user?.sub ?? "service",
      route: "/api/internal/risk-score",
      method: "POST",
      status: String(result.level),
      correlationId,
      decisionId: result.decisionId,
      reason: `action=${action} score=${result.score.toFixed(3)} level=${result.level}`,
      policyVersion: result.policyVersion,
    });

    return NextResponse.json(
      { ...result, correlationId },
      {
        status: 200,
        headers: {
          ...baseHeaders,
          "X-Risk-Level": result.level,
          "X-Policy-Version": result.policyVersion,
        },
      }
    );
  });
}
