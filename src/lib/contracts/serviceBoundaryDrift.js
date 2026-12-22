/**
 * Service Boundary Contract Drift Checker (#1312)
 *
 * Detects schema and contract drift across service boundaries (e.g. API -> Soroban/Stellar indexer,
 * Checkout -> Escrow, Upload -> IPFS) in O(F) time and O(F) space, where F is the total number
 * of fields across compared schemas.
 */

export class ContractDriftError extends Error {
  constructor(message, { code = 'CONTRACT_DRIFT_DETECTED', diffs = [], boundary = null } = {}) {
    super(message);
    this.name = 'ContractDriftError';
    this.code = code;
    this.diffs = diffs;
    this.boundary = boundary;
  }
}

export class BoundaryAuthorizationError extends Error {
  constructor(message = 'Unauthorized contract boundary operation') {
    super(message);
    this.name = 'BoundaryAuthorizationError';
    this.code = 'UNAUTHORIZED_BOUNDARY_OP';
  }
}

const ALLOWED_ROLES = new Set(['ADMIN', 'RELEASE_MANAGER', 'CI_VERIFIER']);

const STELLAR_VALIDATORS = {
  stellarPublicKey: (v) => typeof v === 'string' && /^G[A-Z2-7]{55}$/.test(v),
  sorobanContractId: (v) => typeof v === 'string' && /^C[A-Z2-7]{55}$/.test(v),
  stroops: (v) => (typeof v === 'string' || typeof v === 'number') && /^\d+$/.test(String(v)),
};

export function assertAuthorizedActor(actor) {
  if (!actor || typeof actor !== 'object' || !ALLOWED_ROLES.has(actor.role)) {
    throw new BoundaryAuthorizationError(
      `Actor role "${actor?.role ?? 'unknown'}" is not permitted to manage boundary contracts`
    );
  }
}

/**
 * Compares a producer schema against a consumer expected schema.
 * Time Complexity: O(F) where F = |producer.fields| + |consumer.fields|
 * Space Complexity: O(F) for the diff report.
 */
export function detectBoundaryDrift(boundaryName, producerSchema, consumerSchema) {
  if (!boundaryName || !producerSchema || !consumerSchema) {
    throw new ContractDriftError('Boundary name, producerSchema, and consumerSchema are required', {
      code: 'INVALID_CONTRACT_INPUT',
      boundary: boundaryName ?? null,
    });
  }

  const producerFields = producerSchema.fields || {};
  const consumerFields = consumerSchema.fields || {};
  const diffs = [];

  // Check all consumer-expected fields against producer
  for (const [field, expected] of Object.entries(consumerFields)) {
    const actual = producerFields[field];
    if (!actual) {
      diffs.push({
        field,
        kind: expected.required ? 'MISSING_REQUIRED_FIELD' : 'MISSING_OPTIONAL_FIELD',
        severity: expected.required ? 'breaking' : 'non-breaking',
        expected,
        actual: null,
      });
      continue;
    }

    if (actual.type !== expected.type) {
      diffs.push({
        field,
        kind: 'TYPE_MISMATCH',
        severity: 'breaking',
        expected: expected.type,
        actual: actual.type,
      });
    }

    if (expected.required && !actual.required) {
      diffs.push({
        field,
        kind: 'REQUIRED_TO_OPTIONAL',
        severity: 'breaking',
        expected: true,
        actual: false,
      });
    }

    if (Array.isArray(expected.enum) && Array.isArray(actual.enum)) {
      const actualSet = new Set(actual.enum);
      const removed = expected.enum.filter((v) => !actualSet.has(v));
      if (removed.length > 0) {
        diffs.push({
          field,
          kind: 'ENUM_NARROWED',
          severity: 'breaking',
          removed,
        });
      }
    }
  }

  // Check for newly added producer fields (non-breaking)
  for (const [field, actual] of Object.entries(producerFields)) {
    if (!(field in consumerFields)) {
      diffs.push({
        field,
        kind: 'ADDED_FIELD',
        severity: actual.required ? 'breaking' : 'non-breaking',
        actual,
      });
    }
  }

  const hasBreaking = diffs.some((d) => d.severity === 'breaking');
  const severity = hasBreaking ? 'breaking' : diffs.length > 0 ? 'non-breaking' : 'none';

  return {
    boundary: boundaryName,
    producerVersion: producerSchema.version ?? 'unknown',
    consumerVersion: consumerSchema.version ?? 'unknown',
    drifted: diffs.length > 0,
    severity,
    diffs,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Validates a runtime payload against a registered boundary contract,
 * including Stellar/Soroban-specific types.
 */
export function validateBoundaryPayload(schema, payload) {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['Payload must be a non-null object'] };
  }
  const errors = [];
  const fields = schema?.fields || {};

  for (const [field, spec] of Object.entries(fields)) {
    const value = payload[field];
    if (value === undefined || value === null) {
      if (spec.required) errors.push(`Missing required field: ${field}`);
      continue;
    }
    if (STELLAR_VALIDATORS[spec.type]) {
      if (!STELLAR_VALIDATORS[spec.type](value)) {
        errors.push(`Invalid ${spec.type} format for field: ${field}`);
      }
    } else if (typeof value !== spec.type) {
      errors.push(`Expected ${spec.type} for field ${field}, got ${typeof value}`);
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
      errors.push(`Value "${value}" not in allowed enum for field: ${field}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Fetches remote contract metadata with bounded retry for transient failures.
 */
export async function checkBoundaryWithRetry(
  boundaryName,
  fetchProducerSchema,
  consumerSchema,
  { actor, maxRetries = 2, baseDelayMs = 10, failOnBreaking = true } = {}
) {
  assertAuthorizedActor(actor);

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const producerSchema = await fetchProducerSchema();
      const report = detectBoundaryDrift(boundaryName, producerSchema, consumerSchema);
      if (failOnBreaking && report.severity === 'breaking') {
        throw new ContractDriftError(
          `Breaking contract drift detected on boundary "${boundaryName}"`,
          { diffs: report.diffs, boundary: boundaryName }
        );
      }
      return { ...report, attempts: attempt + 1 };
    } catch (err) {
      if (err instanceof ContractDriftError || err instanceof BoundaryAuthorizationError) {
        throw err;
      }
      lastError = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
      }
    }
  }

  throw new ContractDriftError(
    `Failed to fetch contract for "${boundaryName}" after ${maxRetries + 1} attempts: ${lastError?.message}`,
    { code: 'BOUNDARY_FETCH_FAILED', boundary: boundaryName }
  );
}
