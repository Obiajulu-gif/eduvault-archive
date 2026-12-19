const AUTHORIZED_ROLES = new Set(["admin", "arbiter", "auditor"]);
const PII_KEYS = new Set([
  "email",
  "phone",
  "ssn",
  "taxId",
  "bankAccount",
  "walletSecret",
  "ipAddress",
]);

function redactObject(value, redactedFields, pathPrefix = "") {
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      redactObject(item, redactedFields, `${pathPrefix}[${idx}]`),
    );
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      const fieldPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (PII_KEYS.has(key)) {
        out[key] = "[REDACTED]";
        redactedFields.push(fieldPath);
      } else {
        out[key] = redactObject(val, redactedFields, fieldPath);
      }
    }
    return out;
  }
  return value;
}

/**
 * Exports payout dispute evidence with privacy redaction and bounded retry support.
 */
export async function exportPayoutDisputeEvidence(
  disputeRecord,
  { requesterRole, fetchEvidence, maxRetries = 2 } = {},
) {
  if (!AUTHORIZED_ROLES.has(requesterRole)) {
    throw new Error("Unauthorized: insufficient permissions to export dispute evidence");
  }
  if (!disputeRecord || !disputeRecord.disputeId || !disputeRecord.payoutId) {
    throw new Error("Invalid dispute record: disputeId and payoutId are required");
  }

  let rawEvidence = disputeRecord.evidence ?? {};
  if (typeof fetchEvidence === "function") {
    let attempt = 0;
    let lastError;
    while (attempt <= maxRetries) {
      try {
        rawEvidence = await fetchEvidence(disputeRecord.disputeId);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        attempt += 1;
      }
    }
    if (lastError) {
      throw lastError;
    }
  }

  const redactedFields = [];
  const evidence = redactObject(rawEvidence, redactedFields);

  return {
    disputeId: disputeRecord.disputeId,
    payoutId: disputeRecord.payoutId,
    amount: disputeRecord.amount ?? null,
    redactedFields,
    evidence,
  };
}
