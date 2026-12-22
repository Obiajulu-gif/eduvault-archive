/**
 * Fail-Closed Untrusted Content Validator (#1311)
 *
 * Enforces strict fail-closed validation for untrusted uploads and user-supplied content:
 * - Unknown MIME types, magic-byte mismatches, oversized payloads, dangerous markup,
 *   or unavailable external scanners ALWAYS result in REJECT.
 * - Time Complexity: O(N) where N is content byte length (O(1) for magic-byte header).
 * - Space Complexity: O(1) auxiliary space.
 */

export class ContentAuthorizationError extends Error {
  constructor(message = 'Unauthorized content submission') {
    super(message);
    this.name = 'ContentAuthorizationError';
    this.code = 'UNAUTHORIZED_CONTENT_OP';
  }
}

const ALLOWED_ROLES = new Set(['CREATOR', 'ADMIN', 'MODERATOR']);
const MAX_DEFAULT_BYTES = 10 * 1024 * 1024; // 10 MB

const MAGIC_SIGNATURES = {
  'application/pdf': (buf) => buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF',
  'image/png': (buf) =>
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47,
  'text/plain': (buf) => !buf.includes(0x00), // reject NUL bytes in text
  'text/markdown': (buf) => !buf.includes(0x00),
};

const DANGEROUS_PATTERNS = [
  /<script\b[^>]*>/i,
  /javascript\s*:/i,
  /\bon(?:load|error|click|mouseover)\s*=/i,
  /<iframe\b[^>]*>/i,
];

export function assertContentActor(actor) {
  if (!actor || typeof actor !== 'object' || !ALLOWED_ROLES.has(actor.role)) {
    throw new ContentAuthorizationError(
      `Actor role "${actor?.role ?? 'unknown'}" is not permitted to submit content`
    );
  }
}

export async function validateUntrustedContent(
  { mimeType, buffer, maxBytes = MAX_DEFAULT_BYTES },
  { actor, scanner = null, maxRetries = 2, baseDelayMs = 10 } = {}
) {
  assertContentActor(actor);

  // Fail closed on missing or invalid inputs
  if (!mimeType || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    return {
      allowed: false,
      decision: 'REJECT',
      reason: 'INVALID_OR_EMPTY_CONTENT',
    };
  }

  if (buffer.length > maxBytes) {
    return {
      allowed: false,
      decision: 'REJECT',
      reason: 'PAYLOAD_TOO_LARGE',
    };
  }

  const magicCheck = MAGIC_SIGNATURES[mimeType];
  if (!magicCheck) {
    return {
      allowed: false,
      decision: 'REJECT',
      reason: 'UNSUPPORTED_MIME_TYPE',
    };
  }

  if (!magicCheck(buffer)) {
    return {
      allowed: false,
      decision: 'REJECT',
      reason: 'MAGIC_BYTE_MISMATCH',
    };
  }

  if (mimeType.startsWith('text/')) {
    const text = buffer.toString('utf8');
    for (const pattern of DANGEROUS_PATTERNS) {
      if (pattern.test(text)) {
        return {
          allowed: false,
          decision: 'REJECT',
          reason: 'DANGEROUS_MARKUP_DETECTED',
        };
      }
    }
  }

  // Optional external AV/moderation scanner with bounded retry -> fail closed on exhaustion
  if (typeof scanner === 'function') {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const scanResult = await scanner(buffer, mimeType);
        if (!scanResult || scanResult.clean !== true) {
          return {
            allowed: false,
            decision: 'REJECT',
            reason: scanResult?.reason || 'SCANNER_REJECTED',
            attempts: attempt + 1,
          };
        }
        return {
          allowed: true,
          decision: 'ALLOW',
          reason: 'VALIDATED',
          attempts: attempt + 1,
        };
      } catch (err) {
        lastErr = err;
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
        }
      }
    }
    return {
      allowed: false,
      decision: 'REJECT',
      reason: 'SCANNER_UNAVAILABLE_FAIL_CLOSED',
      error: lastErr?.message,
      attempts: maxRetries + 1,
    };
  }

  return {
    allowed: true,
    decision: 'ALLOW',
    reason: 'VALIDATED',
    attempts: 1,
  };
}
