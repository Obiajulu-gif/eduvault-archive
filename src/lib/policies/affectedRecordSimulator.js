/**
 * Policy Simulation with Affected-Record Previews (#1308)
 *
 * Performs read-only, non-mutating policy simulations and produces bounded
 * affected-record previews.
 *
 * Time Complexity: O(N) where N is the number of evaluated records.
 * Space Complexity: O(min(N, L)) where L is previewLimit (bounded memory).
 */

export class PolicySimulationError extends Error {
  constructor(message, code = 'POLICY_SIMULATION_ERROR') {
    super(message);
    this.name = 'PolicySimulationError';
    this.code = code;
  }
}

export class PolicyAuthorizationError extends Error {
  constructor(message = 'Unauthorized policy simulation') {
    super(message);
    this.name = 'PolicyAuthorizationError';
    this.code = 'UNAUTHORIZED_POLICY_SIM';
  }
}

const ALLOWED_ROLES = new Set(['ADMIN', 'POLICY_AUTHOR', 'AUDITOR']);

const POLICY_EVALUATORS = {
  MIN_PRICE_STROOPS: (record, params) => {
    const min = Number(params?.minStroops);
    if (!Number.isFinite(min) || min < 0) {
      throw new PolicySimulationError('Invalid minStroops parameter', 'INVALID_POLICY_PARAMS');
    }
    if (record.status === 'PUBLISHED' && Number(record.priceStroops) < min) {
      return {
        affected: true,
        after: { ...record, status: 'NEEDS_PRICE_REVIEW' },
        deltaReason: `priceStroops (${record.priceStroops}) < minStroops (${min})`,
      };
    }
    return { affected: false };
  },
  REQUIRE_VERIFIED_CREATOR: (record) => {
    if (record.status === 'PUBLISHED' && !record.creatorVerified) {
      return {
        affected: true,
        after: { ...record, status: 'SUSPENDED_UNVERIFIED' },
        deltaReason: 'creatorVerified is false',
      };
    }
    return { affected: false };
  },
};

export function assertPolicyActor(actor) {
  if (!actor || typeof actor !== 'object' || !ALLOWED_ROLES.has(actor.role)) {
    throw new PolicyAuthorizationError(
      `Actor role "${actor?.role ?? 'unknown'}" is not permitted to simulate policies`
    );
  }
}

export async function simulatePolicyWithPreviews(
  { policyType, params = {}, previewLimit = 25 },
  { actor, fetchRecords, maxRetries = 2, baseDelayMs = 10 }
) {
  assertPolicyActor(actor);

  const evaluator = POLICY_EVALUATORS[policyType];
  if (!evaluator) {
    throw new PolicySimulationError(`Unsupported policyType: ${policyType}`, 'UNKNOWN_POLICY_TYPE');
  }
  if (!Number.isInteger(previewLimit) || previewLimit < 0) {
    throw new PolicySimulationError('previewLimit must be a non-negative integer', 'INVALID_LIMIT');
  }

  let records;
  let lastErr;
  let attempts = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts = attempt + 1;
    try {
      records = await fetchRecords();
      break;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
      }
    }
  }

  if (!Array.isArray(records)) {
    throw new PolicySimulationError(
      `Failed to fetch records for simulation: ${lastErr?.message ?? 'invalid response'}`,
      'RECORD_FETCH_FAILED'
    );
  }

  let affectedCount = 0;
  const previews = [];

  for (const record of records) {
    const res = evaluator(record, params);
    if (res.affected) {
      affectedCount += 1;
      if (previews.length < previewLimit) {
        previews.push({
          id: record.id,
          before: { ...record },
          after: res.after,
          deltaReason: res.deltaReason,
        });
      }
    }
  }

  return {
    dryRun: true,
    policyType,
    totalEvaluated: records.length,
    affectedCount,
    unchangedCount: records.length - affectedCount,
    previewLimit,
    previewsTruncated: affectedCount > previews.length,
    previews,
    attempts,
  };
}
