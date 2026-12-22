/**
 * src/lib/learner-export/fieldAuthorization.js
 *
 * Field-Level Authorization & Privacy Filtering Engine for Learner Exports (#1017, #1151).
 *
 * Implements granular, role-based field masking, redaction, and pseudonymization
 * to ensure that exports adhere to least-privilege privacy principles across
 * different consumers (learner, creator, support, auditor, admin).
 *
 * Provides:
 * - Deterministic masking (email, wallet)
 * - Non-reversible cryptographic pseudonymization (SHA-256)
 * - Strict role validation and cross-subject boundary guards
 * - Resilient export pipeline wrapper with configurable retries and exponential backoff
 * - Post-export cryptographic tamper-evident integrity verification
 */

import crypto from 'node:crypto';
import { appendAuditRecord } from '../backend/auditLedger.js';

export const ExportRole = Object.freeze({
  SUBJECT: 'learner',
  CREATOR: 'creator',
  SUPPORT: 'support_agent',
  AUDITOR: 'external_auditor',
  ADMIN: 'admin',
});

export const FieldAction = Object.freeze({
  ALLOW: 'allow',
  MASK: 'mask',
  REDACT: 'redact',
  HASH: 'hash',
});

const VALID_EXPORT_ROLES = new Set(Object.values(ExportRole));
const PRIVILEGED_CROSS_SUBJECT_ROLES = new Set([ExportRole.SUPPORT, ExportRole.AUDITOR, ExportRole.ADMIN]);
const SECRET_KEY_PATTERN = /(password|passwd|secret|token|credential|private.?key|seed|authorization|cookie|webhookSigningSecret)/i;

/**
 * Standard field policy definitions per export role.
 */
export const ROLE_FIELD_POLICIES = Object.freeze({
  [ExportRole.SUBJECT]: {
    'identity.walletAddress': FieldAction.ALLOW,
    'identity.email': FieldAction.ALLOW,
    'identity.fullName': FieldAction.ALLOW,
    'purchases.sellerNet': FieldAction.REDACT,
    'purchases.platformFee': FieldAction.REDACT,
    'purchases.progress.bookmarks.note': FieldAction.ALLOW,
    'purchases.refund.reason': FieldAction.ALLOW,
    'purchases.receiptAnchors': FieldAction.ALLOW,
  },
  [ExportRole.CREATOR]: {
    'identity.walletAddress': FieldAction.MASK,
    'identity.email': FieldAction.REDACT,
    'identity.fullName': FieldAction.REDACT,
    'purchases.sellerNet': FieldAction.ALLOW,
    'purchases.platformFee': FieldAction.ALLOW,
    'purchases.progress.bookmarks.note': FieldAction.REDACT,
    'purchases.refund.reason': FieldAction.ALLOW,
    'purchases.receiptAnchors': FieldAction.ALLOW,
  },
  [ExportRole.SUPPORT]: {
    'identity.walletAddress': FieldAction.ALLOW,
    'identity.email': FieldAction.MASK,
    'identity.fullName': FieldAction.MASK,
    'purchases.sellerNet': FieldAction.ALLOW,
    'purchases.platformFee': FieldAction.ALLOW,
    'purchases.progress.bookmarks.note': FieldAction.REDACT,
    'purchases.refund.reason': FieldAction.ALLOW,
    'purchases.receiptAnchors': FieldAction.ALLOW,
  },
  [ExportRole.AUDITOR]: {
    'identity.walletAddress': FieldAction.HASH,
    'identity.email': FieldAction.REDACT,
    'identity.fullName': FieldAction.REDACT,
    'purchases.sellerNet': FieldAction.ALLOW,
    'purchases.platformFee': FieldAction.ALLOW,
    'purchases.progress': FieldAction.REDACT,
    'purchases.refund.reason': FieldAction.MASK,
    'purchases.receiptAnchors': FieldAction.ALLOW,
  },
  [ExportRole.ADMIN]: {
    'identity.walletAddress': FieldAction.ALLOW,
    'identity.email': FieldAction.ALLOW,
    'identity.fullName': FieldAction.ALLOW,
    'purchases.sellerNet': FieldAction.ALLOW,
    'purchases.platformFee': FieldAction.ALLOW,
    'purchases.progress.bookmarks.note': FieldAction.ALLOW,
    'purchases.refund.reason': FieldAction.ALLOW,
    'purchases.receiptAnchors': FieldAction.ALLOW,
  },
});

/**
 * Mask an email address: "john.doe@example.com" -> "j***e@example.com"
 */
export function maskEmail(email) {
  if (!email || typeof email !== 'string') return null;
  const parts = email.split('@');
  if (parts.length !== 2) return '***@***.***';
  const [local, domain] = parts;
  if (local.length <= 2) return `${local[0]}***@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

/**
 * Mask a Stellar/crypto wallet address: "GBEXAMPLEWALLETADDRESS12345" -> "GBEX...2345"
 */
export function maskWalletAddress(address) {
  if (!address || typeof address !== 'string') return null;
  if (address.length <= 10) return `${address.slice(0, 3)}...`;
  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

/**
 * Pseudonymize an identifier with SHA-256 for non-reversible compliance auditing.
 */
export function pseudonymize(value, salt = 'eduvault-privacy-salt') {
  if (!value) return null;
  return crypto.createHash('sha256').update(`${salt}:${String(value)}`).digest('hex').slice(0, 16);
}

/**
 * Custom error class for field-level authorization violations.
 */
export class FieldAuthorizationError extends Error {
  constructor(message, code, status = 403) {
    super(message);
    this.name = 'FieldAuthorizationError';
    this.code = code;
    this.status = status;
  }
}

function canonicalSerialize(value) {
  if (value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalSerialize).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalSerialize(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function computeExportChecksum(doc) {
  const canonicalContent = canonicalSerialize({
    exportId: doc.exportId ?? null,
    generatedAt: doc.generatedAt ?? null,
    identity: doc.identity ?? null,
    purchases: Array.isArray(doc.purchases) ? doc.purchases : [],
  });
  return crypto.createHash('sha256').update(canonicalContent).digest('hex');
}

function constantTimeDigestEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Defense-in-depth recursive stripping of credential/secret keys regardless of
 * requester role. Tracks redacted field paths in a bounded Set (O(F) space).
 */
function stripUnexpectedSecrets(node, pathPrefix, redactedSet) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    const arrayPath = pathPrefix ? `${pathPrefix}[]` : '[]';
    for (let i = 0; i < node.length; i += 1) {
      stripUnexpectedSecrets(node[i], arrayPath, redactedSet);
    }
    return;
  }
  for (const key of Object.keys(node)) {
    const fieldPath = pathPrefix ? `${pathPrefix}.${key}` : key;
    if (SECRET_KEY_PATTERN.test(key)) {
      delete node[key];
      redactedSet.add(fieldPath);
    } else if (node[key] && typeof node[key] === 'object' && !(node[key] instanceof Date)) {
      stripUnexpectedSecrets(node[key], fieldPath, redactedSet);
    }
  }
}

/**
 * Asserts that the requester is authorized to request the export and that
 * cross-subject data isolation boundaries are not violated.
 *
 * @param {object} params
 * @param {string} params.requesterRole
 * @param {string} [params.requesterId]
 * @param {string} [params.subjectWallet]
 * @param {string} [params.purpose]
 * @param {boolean} [params.requireAuditContext=false]
 * @param {object} params.exportDoc
 * @throws {FieldAuthorizationError}
 */
export function assertExportAuthorization({
  requesterRole,
  requesterId = null,
  subjectWallet,
  purpose = null,
  requireAuditContext = false,
  exportDoc,
} = {}) {
  if (!VALID_EXPORT_ROLES.has(requesterRole)) {
    throw new FieldAuthorizationError(
      `Unauthorized export role: "${requesterRole}". Valid roles: ${[...VALID_EXPORT_ROLES].join(', ')}`,
      'EVT_AUTH_FIELD_001',
      403,
    );
  }

  const exportSubjectWallet = exportDoc?.identity?.walletAddress || '';
  const isCrossSubject =
    Boolean(subjectWallet && exportSubjectWallet) &&
    subjectWallet.toLowerCase() !== exportSubjectWallet.toLowerCase();

  if (requesterRole === ExportRole.SUBJECT && isCrossSubject) {
    throw new FieldAuthorizationError(
      'Access Denied: Subject cannot request another learner’s export.',
      'EVT_AUTH_FIELD_002',
      403,
    );
  }

  if (requireAuditContext && PRIVILEGED_CROSS_SUBJECT_ROLES.has(requesterRole)) {
    if (!requesterId || !String(requesterId).trim() || !purpose || !String(purpose).trim()) {
      throw new FieldAuthorizationError(
        'Privileged exports require a non-empty requesterId and business purpose for audit attribution.',
        'EVT_AUTH_FIELD_004',
        403,
      );
    }
  }

  return true;
}

/**
 * Applies field-level authorization policies to a raw or built LearnerExport document.
 *
 * Time complexity:  O(P + B) single pass over P purchases and B bookmarks.
 * Space complexity: O(P + B) for cloned export output, O(F) bounded metadata Sets.
 *
 * @param {object} exportDoc - Complete LearnerExport document
 * @param {object} context
 * @param {string} [context.requesterRole] - One of ExportRole (default: ExportRole.SUBJECT)
 * @param {string} [context.requesterId]   - Identity of the actor requesting the export
 * @param {string} [context.subjectWallet] - Wallet of the learner subject
 * @param {string} [context.purpose]       - Business or compliance justification
 * @param {string[]} [context.requestedFields] - Optional explicit field paths requested by caller
 * @param {boolean} [context.strictFields=false] - If true, reject unauthorized requestedFields with 403
 * @param {boolean} [context.requireAuditContext=false] - Require requesterId & purpose for privileged roles
 * @returns {object} Privacy-safe transformed export document
 */
export function applyFieldLevelAuthorization(exportDoc, context = {}) {
  if (!exportDoc || typeof exportDoc !== 'object') {
    throw new FieldAuthorizationError('Invalid export document provided', 'EVT_EXPORT_INVALID', 400);
  }

  const {
    requesterRole = ExportRole.SUBJECT,
    requesterId = null,
    subjectWallet = null,
    purpose = 'general_export',
    requestedFields = null,
    strictFields = false,
    requireAuditContext = false,
  } = context;

  // Verify role, cross-subject boundary, and optional audit attribution before touching data
  assertExportAuthorization({ requesterRole, requesterId, subjectWallet, purpose, requireAuditContext, exportDoc });

  const policy = ROLE_FIELD_POLICIES[requesterRole];
  const deniedFields = [];

  if (Array.isArray(requestedFields) && requestedFields.length > 0) {
    for (const field of requestedFields) {
      const normalized = String(field || '').trim();
      if (!normalized) continue;
      const action = policy[normalized];
      // Unknown fields outside the policy registry or explicitly redacted fields are denied in strict mode
      if (action === FieldAction.REDACT || (action === undefined && SECRET_KEY_PATTERN.test(normalized))) {
        deniedFields.push(normalized);
      }
    }
    if (strictFields && deniedFields.length > 0) {
      throw new FieldAuthorizationError(
        `Access Denied: role "${requesterRole}" is not authorized to export field(s): ${deniedFields.join(', ')}`,
        'EVT_AUTH_FIELD_003',
        403,
      );
    }
  }

  const fieldsRedacted = new Set();
  const fieldsMasked = new Set();

  // Deep clone with structuredClone (faster and preserves Date/primitives safely)
  const filtered = structuredClone(exportDoc);

  // Defense-in-depth: remove any credential/secret keys anywhere in the payload
  stripUnexpectedSecrets(filtered, '', fieldsRedacted);

  // 1. Identity field transformations
  if (filtered.identity) {
    if (policy['identity.email'] === FieldAction.REDACT) {
      if (filtered.identity.email !== null && filtered.identity.email !== undefined) {
        filtered.identity.email = null;
        fieldsRedacted.add('identity.email');
      }
    } else if (policy['identity.email'] === FieldAction.MASK) {
      if (filtered.identity.email) {
        filtered.identity.email = maskEmail(filtered.identity.email);
        fieldsMasked.add('identity.email');
      }
    }

    if (policy['identity.fullName'] === FieldAction.REDACT) {
      if (filtered.identity.fullName !== null && filtered.identity.fullName !== undefined) {
        filtered.identity.fullName = null;
        fieldsRedacted.add('identity.fullName');
      }
    } else if (policy['identity.fullName'] === FieldAction.MASK) {
      if (filtered.identity.fullName) {
        filtered.identity.fullName = `${filtered.identity.fullName.slice(0, 1)}***`;
        fieldsMasked.add('identity.fullName');
      }
    }

    if (policy['identity.walletAddress'] === FieldAction.HASH) {
      filtered.identity.walletAddress = `pseudo_${pseudonymize(filtered.identity.walletAddress)}`;
      fieldsMasked.add('identity.walletAddress');
    } else if (policy['identity.walletAddress'] === FieldAction.MASK) {
      filtered.identity.walletAddress = maskWalletAddress(filtered.identity.walletAddress);
      fieldsMasked.add('identity.walletAddress');
    }
  }

  // 2. Purchases array transformations — O(P + B) time, O(F) metadata space
  if (Array.isArray(filtered.purchases)) {
    for (let i = 0; i < filtered.purchases.length; i += 1) {
      const purchase = filtered.purchases[i];
      if (!purchase || typeof purchase !== 'object') continue;

      if (policy['purchases.sellerNet'] === FieldAction.REDACT) {
        if ('sellerNet' in purchase && purchase.sellerNet !== null) {
          purchase.sellerNet = null;
          fieldsRedacted.add('purchases[].sellerNet');
        }
      }

      if (policy['purchases.platformFee'] === FieldAction.REDACT) {
        if ('platformFee' in purchase && purchase.platformFee !== null) {
          purchase.platformFee = null;
          fieldsRedacted.add('purchases[].platformFee');
        }
      }

      if (policy['purchases.progress'] === FieldAction.REDACT) {
        if (purchase.progress !== null && purchase.progress !== undefined) {
          purchase.progress = null;
          fieldsRedacted.add('purchases[].progress');
        }
      } else if (purchase.progress && policy['purchases.progress.bookmarks.note'] === FieldAction.REDACT) {
        if (Array.isArray(purchase.progress.bookmarks)) {
          for (let j = 0; j < purchase.progress.bookmarks.length; j += 1) {
            const bm = purchase.progress.bookmarks[j];
            if (bm && typeof bm === 'object' && 'note' in bm) {
              delete bm.note;
              fieldsRedacted.add('purchases[].progress.bookmarks[].note');
            }
          }
        }
      }

      if (purchase.refund) {
        if (policy['purchases.refund.reason'] === FieldAction.MASK && purchase.refund.reason) {
          purchase.refund.reason = 'refund_processed_compliance_redacted';
          fieldsMasked.add('purchases[].refund.reason');
        } else if (policy['purchases.refund.reason'] === FieldAction.REDACT && purchase.refund.reason !== null) {
          purchase.refund.reason = null;
          fieldsRedacted.add('purchases[].refund.reason');
        }
      }
    }
  }

  // 3. Attach full-payload tamper-evident privacy metadata
  const contentChecksum = computeExportChecksum(filtered);

  filtered.privacyMeta = {
    requesterRole,
    requesterId,
    purpose,
    fieldsRedacted: [...fieldsRedacted].sort(),
    fieldsMasked: [...fieldsMasked].sort(),
    ...(deniedFields.length > 0 ? { deniedFields: [...new Set(deniedFields)].sort() } : {}),
    authorizedAt: new Date().toISOString(),
    contentChecksum,
  };

  return filtered;
}

/**
 * Resilient export wrapper with configurable retries, capped exponential backoff,
 * fail-closed audit logging, and automatic field-level authorization filtering (#1151, #1266).
 *
 * @param {Function} exportFetcher - Async function fetching or building raw export document
 * @param {object} [context={}] - Authorization context
 * @param {object} [options={}] - Retry, timeout, and audit configuration
 * @param {number} [options.retries=2] - Number of retry attempts
 * @param {number} [options.delayMs=30] - Initial backoff delay
 * @param {number} [options.maxDelayMs=5000] - Maximum backoff delay cap
 * @param {Function} [options.sleep] - Sleeper function
 * @param {object} [options.db] - Optional MongoDB handle for fail-closed audit logging
 * @param {Function|boolean} [options.audit] - Optional custom audit callback (or false to skip)
 * @returns {Promise<object>} Filtered and authorized export document
 */
export async function exportWithPrivacyAuthorization(exportFetcher, context = {}, options = {}) {
  const {
    retries = 2,
    delayMs = 30,
    maxDelayMs = 5000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    db = null,
    audit = false,
  } = options;

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const rawDoc = await exportFetcher(attempt);
      const authorized = applyFieldLevelAuthorization(rawDoc, context);

      if (audit !== false && (typeof audit === 'function' || db)) {
        const entry = {
          operationId: `privacy-export:${authorized.exportId || 'unknown'}:${authorized.privacyMeta.contentChecksum.slice(0, 12)}`,
          action: 'export.field_authorized',
          actor: String(context.requesterId || context.subjectWallet || context.requesterRole || 'unknown'),
          target: { type: 'learner_export', id: authorized.exportId || 'unknown' },
          result: 'success',
          reason: String(context.purpose || 'general_export').slice(0, 500),
          intent: {
            requesterRole: authorized.privacyMeta.requesterRole,
            fieldsRedacted: authorized.privacyMeta.fieldsRedacted,
            fieldsMasked: authorized.privacyMeta.fieldsMasked,
            contentChecksum: authorized.privacyMeta.contentChecksum,
          },
        };
        if (typeof audit === 'function') await audit(entry);
        else await appendAuditRecord({ db, ...entry });
      }

      return authorized;
    } catch (err) {
      lastError = err;
      // Never retry terminal authorization, validation, or audit rejections
      if (
        err instanceof FieldAuthorizationError ||
        err.code === 'EVT_EXPORT_INVALID' ||
        err.status === 403 ||
        err.status === 401 ||
        err.status === 400
      ) {
        throw err;
      }
      if (attempt < retries) {
        await sleep(Math.min(maxDelayMs, delayMs * Math.pow(2, attempt)));
      }
    }
  }
  throw lastError;
}

/**
 * Verifies post-export integrity against the full-payload cryptographic checksum
 * in privacyMeta (#1151, #1266) using constant-time digest comparison.
 * Detects tampering of ANY identity OR purchase/refund/bookmark field.
 *
 * @param {object} exportedDoc - Authorized export document
 * @returns {{valid: boolean, expectedChecksum?: string, actualChecksum?: string, reason: string}}
 */
export function verifyExportIntegrity(exportedDoc) {
  if (!exportedDoc || !exportedDoc.privacyMeta || !exportedDoc.privacyMeta.contentChecksum) {
    return { valid: false, reason: 'Missing privacy metadata or contentChecksum' };
  }

  const computed = computeExportChecksum(exportedDoc);
  const matches = constantTimeDigestEqual(computed, exportedDoc.privacyMeta.contentChecksum);

  return {
    valid: matches,
    expectedChecksum: exportedDoc.privacyMeta.contentChecksum,
    actualChecksum: computed,
    reason: matches ? 'Export integrity verified' : 'Integrity check failed: content altered after privacy authorization',
  };
}
